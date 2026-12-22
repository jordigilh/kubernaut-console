// Production settings screens for kubernaut-console #173.
//
// Three ownership domains, kept strictly separate (screen contracts in
// docs/design/console/screen-contracts.md):
//
// - settings.console — browser-local preferences. The current in-memory
//   theme preview and UTC/reduced-motion notes. Appearance change is not
//   platform mutation; persisted preferences are a separate host contract.
// - settings.platform was retired by the #323 contract audit: the sanitized
//   effective-configuration read it awaited is CLOSED NOT_PLANNED upstream
//   (kubernaut#2767). The administration hub states the operator/GitOps
//   ownership boundary as a static note; no screen or host read exists.
// - settings.access — trusted identity and capability context from the
//   verified session. Display name, avatar and email are explicitly not
//   identity or capability evidence. No assign-role/token/credential
//   management; distinct safe states for authentication loading, denial,
//   dependency failure and ready (ASVS 14.4: no secrets in the browser; the
//   principal key is a non-credential host-verified identity key).
//
// Every read fails closed to its honest state; none of these screens ever
// renders fixture data as live.

import { useState } from "react";
import { ReadStatePanel, type ReadStatus } from "./foundation";
import { formatConsoleRoute, type ConsoleRoute } from "./routes";
import { useReadOutcome } from "./use-read-outcome";
import { plainClick } from "./plain-click";
import type { NavigationId } from "./registry";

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
  return <p><a href={path} onClick={(event) => { if (plainClick(event)) { event.preventDefault(); navigate(path); } }}>Back to settings</a></p>;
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
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Console settings" state={{ status: "forbidden", message: "The administration area is not available." }} />
      </section>
    );
  }
  return <div className="kn-console-screen kn-console-settings" data-screen="settings.console">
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

export interface SettingsAccessScreenProps {
  route: ConsoleRoute;
  access: readonly NavigationId[];
  navigate: (path: string) => void;
  /** Trusted identity read from the host's verified auth contract; absent ⇒ honest unavailable. */
  readAccessContext?: () => Promise<AccessContextReadOutcome>;
}

export function SettingsAccessScreen({ route, access, navigate, readAccessContext }: SettingsAccessScreenProps) {
  void route; // No route parameters.
  // Least privilege: the reader is only invoked for authorized users. Passing
  // undefined when the administration grant is absent keeps the host read
  // from firing for a reader who would only ever see Access denied.
  const admin = access.includes("administration");
  const [retryNonce, setRetryNonce] = useState(0);
  const outcome = useReadOutcome(admin ? readAccessContext : undefined, retryNonce);
  if (!admin) {
    return (
      // #354 follow-up (owner ruling 2026-12-21): the forbidden branch joins
      // the screen wrapper (the #175 dark-canvas rationale — see
      // administration-page.tsx).
      <section className="kn-console-screen">
        <ReadStatePanel label="Access context" state={{ status: "forbidden", message: "The administration area is not available." }} />
      </section>
    );
  }
  const effective: AccessContextReadOutcome = readAccessContext === undefined
    ? { status: "unavailable", message: "No trusted identity read is wired in this host; the access context stays unknown." }
    : outcome;
  const data = effective.data;
  return <div className="kn-console-screen kn-console-settings" data-screen="settings.access">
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
        <p>Display name: {data.displayName ?? "not supplied"} · Email: {data.email ?? "not supplied"}</p>
        {/* #354 PR 5 (OCR review): the disclaimer is its own closing note —
         * mixing recorded display values into the qualification paragraph
         * painted the values with the annotation treatment, inverting the
         * family's AU-2/AU-3 demarcation (recorded content must not read
         * as an honesty note). */}
        <p>Display fields are not trusted identity or capability evidence.</p>
      </>}
    </ReadStatePanel>
    <p>No role assignment, token or credential management exists here. Sign-out is owned by the host session, not this screen.</p>
  </div>;
}
