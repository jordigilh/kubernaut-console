// Production settings screens for kubernaut-console #173.
//
// Three ownership domains, kept strictly separate (screen contracts in
// docs/design/console/screen-contracts.md):
//
// - settings.console — browser-local preferences. The current in-memory
//   theme preview and UTC/reduced-motion notes. Appearance change is not
//   platform mutation; persisted preferences are a separate host contract.
// - settings.platform — operator/GitOps-managed effective configuration.
//   Renders a host-supplied sanitized read when one exists; unknown stays
//   unknown (never coerced to default/healthy). No backend URL/secret
//   editor, connection test, restart, save or rollback (FedRAMP CM-3/CM-5).
// - settings.access — trusted identity and capability context from the
//   verified session. Display name, avatar and email are explicitly not
//   identity or capability evidence. No assign-role/token/credential
//   management; distinct safe states for authentication loading, denial,
//   dependency failure and ready (ASVS 14.4: no secrets in the browser; the
//   principal key is a non-credential host-verified identity key).
//
// Every read fails closed to its honest state; none of these screens ever
// renders fixture data as live.

import { useEffect, useState } from "react";
import { ReadStatePanel, type ReadStatus } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import type { NavigationId } from "./registry";

function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

/** One sanitized platform setting projection supplied by a qualified host read. */
export interface PlatformSettingRecord {
  id: string;
  /** Ownership source (operator/GitOps); never inferred client-side. */
  owner: string;
  /** Effective sanitized value; "unknown" stays unknown. */
  value: string;
}

export interface PlatformSettingsData {
  items: readonly PlatformSettingRecord[];
  observedAt: string;
}

export interface PlatformSettingsReadOutcome {
  status: ReadStatus;
  message?: string;
  data?: PlatformSettingsData;
}

/** Trusted identity context from the host's verified auth contract. */
export interface AccessContextRecord {
  /** Host-verified, non-credential identity key. */
  principalKey: string;
  /** Presence of a verified session generation (OIDC sid); never its value. */
  authSessionRecorded: boolean;
  /** Display fields — explicitly not identity or capability evidence. */
  displayName: string | undefined;
  email: string | undefined;
}

export interface AccessContextReadOutcome {
  status: ReadStatus;
  message?: string;
  data?: AccessContextRecord;
}

function AdministrationBackLink({ navigate }: { navigate: (path: string) => void }) {
  const path = formatConsoleRoute("administration");
  return <p><a href={path} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(path); } }}>Back to administration</a></p>;
}

/**
 * Hook shared by the read-backed settings screens: fetch on read-identity or
 * retry change, guard the outcome to the read that produced it, and fail
 * closed on a thrown read. The read must be referentially stable across
 * renders (host factories are constructed once).
 */
function useReadOutcome<T extends { status: ReadStatus; message?: string }>(read: (() => Promise<T>) | undefined, retryNonce: number): T {
  const [live, setLive] = useState<{ read: () => Promise<T>; nonce: number; outcome: T } | null>(null);
  useEffect(() => {
    if (!read) {
      setLive(null);
      return;
    }
    let cancelled = false;
    setLive({ read, nonce: retryNonce, outcome: { status: "loading" } as T });
    // A synchronous throw from the reader itself is handled by the same
    // fail-closed path as a rejected promise.
    Promise.resolve()
      .then(() => read!())
      .then((outcome) => {
        if (!cancelled) setLive({ read, nonce: retryNonce, outcome });
      })
      .catch(() => {
        if (!cancelled) setLive({ read, nonce: retryNonce, outcome: { status: "unavailable", message: "The read failed." } as T });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read identity and retry nonce own the fetch lifecycle
  }, [read, retryNonce]);
  return live !== null && live.read === read && live.nonce === retryNonce ? live.outcome : ({ status: "loading" } as T);
}

export interface SettingsConsoleScreenProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Current in-memory theme preview; absent means the host supplies none. */
  theme?: "light" | "dark";
  /** Preview another theme; absent means the host allows no preview change here. */
  onPreviewTheme?: () => void;
}

export function SettingsConsoleScreen({ route, access, navigate, theme, onPreviewTheme }: SettingsConsoleScreenProps) {
  void route; // No route parameters.
  if (!access.includes("administration")) {
    return <ReadStatePanel label="Console settings" state={{ status: "forbidden", message: "The administration area is not available." }} />;
  }
  return <div className="kn-console-settings" data-screen="settings.console">
    <header><h1>Console settings</h1><p>Browser-local preferences. Owned by this browser; separate from platform configuration and identity.</p></header>
    <AdministrationBackLink navigate={navigate} />
    <ReadStatePanel label="Console preferences" state={{ status: "ready" }}>
      <p>Appearance (in-memory preview): {theme === undefined ? "Not supplied by this host" : theme}</p>
      {onPreviewTheme === undefined
        ? <p>Theme preview change is not available in this host.</p>
        : <button type="button" onClick={onPreviewTheme}>Preview {theme === "dark" ? "light" : "dark"} theme</button>}
      <p>UTC display preference: not recorded.</p>
      <p>Reduced-motion preference: not recorded.</p>
      <p>These preferences are browser-local and are not persisted by this console; persistence is a separate host contract. Appearance change is not platform mutation.</p>
    </ReadStatePanel>
  </div>;
}

export interface SettingsPlatformScreenProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Qualified sanitized platform-settings read; absent ⇒ honest unavailable. */
  readPlatformSettings?: () => Promise<PlatformSettingsReadOutcome>;
}

export function SettingsPlatformScreen({ route, access, navigate, readPlatformSettings }: SettingsPlatformScreenProps) {
  void route; // No route parameters.
  // Least privilege: the reader is only invoked for authorized users. Passing
  // undefined when the administration grant is absent keeps the host read
  // (and anything it calls, e.g. provider.getUser()) from firing at all for
  // a reader who would only ever see Access denied.
  const admin = access.includes("administration");
  const [retryNonce, setRetryNonce] = useState(0);
  const outcome = useReadOutcome(admin ? readPlatformSettings : undefined, retryNonce);
  if (!admin) {
    return <ReadStatePanel label="Platform settings" state={{ status: "forbidden", message: "The administration area is not available." }} />;
  }
  const effective: PlatformSettingsReadOutcome = readPlatformSettings === undefined
    ? { status: "unavailable", message: "No authorized sanitized platform-configuration read exists yet; effective values stay unknown." }
    : outcome;
  const data = effective.data;
  return <div className="kn-console-settings" data-screen="settings.platform">
    <header><h1>Platform settings</h1><p>Operator- and GitOps-managed effective configuration. Owned by the platform, not this console.</p></header>
    <AdministrationBackLink navigate={navigate} />
    <ReadStatePanel
      label="Platform settings read"
      state={{ status: effective.status, provenance: data !== undefined ? { source: "platform settings read", observedAt: data.observedAt } : undefined, message: effective.message }}
      onRetry={effective.status === "unavailable" && readPlatformSettings !== undefined ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {data !== undefined && (data.items.length === 0
        ? <p>No platform settings supplied.</p>
        : <ul>{data.items.map((setting) => <li key={setting.id}>
          <p>Setting: {setting.id}</p>
          <p>Ownership source: {setting.owner}</p>
          <p>Effective sanitized value: {setting.value}</p>
        </li>)}</ul>)}
    </ReadStatePanel>
    <p>Unknown values stay unknown — unknown is not default or healthy. No backend URL or secret editor, connection test, restart, save or rollback exists here.</p>
  </div>;
}

export interface SettingsAccessScreenProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Trusted identity read from the host's verified auth contract; absent ⇒ honest unavailable. */
  readAccessContext?: () => Promise<AccessContextReadOutcome>;
}

export function SettingsAccessScreen({ route, access, navigate, readAccessContext }: SettingsAccessScreenProps) {
  void route; // No route parameters.
  // Least privilege: same deny-does-nothing gate as the platform screen — the
  // access reader (which calls provider.getUser()) never fires without the
  // administration grant, so a denied reader performs no host reads.
  const admin = access.includes("administration");
  const [retryNonce, setRetryNonce] = useState(0);
  const outcome = useReadOutcome(admin ? readAccessContext : undefined, retryNonce);
  if (!admin) {
    return <ReadStatePanel label="Access context" state={{ status: "forbidden", message: "The administration area is not available." }} />;
  }
  const effective: AccessContextReadOutcome = readAccessContext === undefined
    ? { status: "unavailable", message: "No trusted identity read is wired in this host; the access context stays unknown." }
    : outcome;
  const data = effective.data;
  return <div className="kn-console-settings" data-screen="settings.access">
    <header><h1>Access context</h1><p>Trusted identity and capability context from the verified session, separate from display fields.</p></header>
    <AdministrationBackLink navigate={navigate} />
    <ReadStatePanel
      label="Access context read"
      state={{ status: effective.status, provenance: data !== undefined ? { source: "verified session" } : undefined, message: effective.message }}
      onRetry={effective.status === "unavailable" && readAccessContext !== undefined ? () => setRetryNonce((nonce) => nonce + 1) : undefined}
    >
      {data !== undefined && <>
        <p>Trusted principal: {data.principalKey}</p>
        <p>Verified session generation: {data.authSessionRecorded ? "recorded" : "not recorded"}</p>
        <p>Trusted capabilities: Unknown — no trusted capability source is wired yet.</p>
        <p>Display name: {data.displayName ?? "not supplied"} · Email: {data.email ?? "not supplied"} — display fields are not trusted identity or capability evidence.</p>
      </>}
    </ReadStatePanel>
    <p>No role assignment, token or credential management exists here. Sign-out is owned by the host session, not this screen.</p>
  </div>;
}
