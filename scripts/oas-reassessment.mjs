// Reassessment-trigger logic for the GENERATOR-LIMITATIONS records
// (the generator-drift reassessment trigger): the documented openapi-typescript
// over-statements stay valid only while the pinned generator stays the one
// the records were audited against. oas/pin.json records the generator
// version; this module is the single source of truth for what "drift" means
// and for the re-audit diagnostics, so verify:oas, gen:oas and the scheduled
// upstream drift probe (scripts/oas-drift-probe.mjs) all speak the same
// language. The logic is pure (callers feed versions in, tests feed cases);
// the one fs-touching helper, readInstalledGeneratorVersion, reads fail-closed.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Parse pin.json text fail-closed: a syntax-broken pin must produce the
 * module's diagnostic voice, never a raw JSON.parse stack trace (the drift
 * probe runs unattended on a schedule, where a stack trace is the worst
 * possible re-audit prompt).
 */
export function parsePin(pinJsonText) {
  try {
    const pin = JSON.parse(pinJsonText);
    if (!pin || typeof pin !== "object" || Array.isArray(pin)) {
      return { ok: false, diagnostic: "oas/pin.json does not contain a JSON object; cannot enforce the generator reassessment gate. Fix the pin." };
    }
    return { ok: true, pin };
  } catch {
    return { ok: false, diagnostic: "oas/pin.json is not valid JSON; cannot enforce the generator reassessment gate. Fix the pin." };
  }
}

/**
 * Read the installed generator's version fail-closed: a missing/corrupt
 * install surfaces as the check's own diagnostic (installed: undefined),
 * never as a raw ENOENT/JSON.parse stack trace.
 */
export function readInstalledGeneratorVersion(packagesUiCoreDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(packagesUiCoreDir, "node_modules/openapi-typescript/package.json"), "utf8"));
    // Empty/whitespace versions are as unresolvable as missing ones: gen:oas
    // treats undefined as "refuse even under OAS_ALLOW_GENERATOR_DRIFT".
    if (typeof pkg?.version !== "string") return undefined;
    const version = pkg.version.trim();
    return version === "" ? undefined : version;
  } catch {
    return undefined;
  }
}

/** Resolve the pinned generator version from a parsed pin.json object. */
export function pinnedGeneratorVersion(pin) {
  if (!pin || typeof pin !== "object") {
    return { ok: false, diagnostic: "oas/pin.json is not a JSON object; cannot resolve the pinned openapi-typescript version. Fix the pin." };
  }
  const version = pin["openapi-typescript"];
  if (typeof version !== "string" || version.trim() === "") {
    return { ok: false, diagnostic: "oas/pin.json is missing the \"openapi-typescript\" generator version. Record it before regenerating (issue #317 reassessment records depend on it)." };
  }
  return { ok: true, version };
}

const REAUDIT_HINT =
  "Re-audit ALL FOUR GENERATOR-LIMITATIONS records in scripts/oas-banner.mjs (issue #317: 1. the `not` keyword on ConsoleRemediationCaseWorkspaceWithheld; 2. the conditional X-Kubernaut-Backend-Incarnation 429 header; 3. the postA2AStatus 200 body typed as a single frame where the wire body is a frame sequence; 4. StatusSubscribeRequest.id precision above 2^53, and its JsonRpcRequest.id / JsonRpcResponse.id twins): regenerate with gen:oas, review the diff against the banner's claims, update the banner and pin.json's generator version, and only then commit. If the generator now enforces a documented record, the runtime enforcement in investigations-read.ts (record 1) or a2a-status-client.ts's narrowing guards (record 3) STAYS unless the generated type provably enforces the same guarantee and reviews ratify removal.";

/**
 * Installed-vs-pinned generator drift: fires when the generator actually
 * used by this checkout deviates from the version the records were audited
 * against (a dependency bump in either direction, exact match required).
 */
export function checkInstalledGenerator({ installed, pinned }) {
  if (typeof installed !== "string" || installed.trim() === "") {
    return { ok: false, diagnostic: `Cannot resolve the installed openapi-typescript version (got: ${JSON.stringify(installed)}). The gen/verify pipeline needs it to enforce the reassessment gate.` };
  }
  if (installed !== pinned) {
    return {
      ok: false,
      diagnostic: `Generator drift: installed openapi-typescript ${installed} != pinned ${pinned}. ${REAUDIT_HINT}`,
    };
  }
  return { ok: true, diagnostic: `openapi-typescript ${pinned} matches the pin; the GENERATOR-LIMITATIONS records were audited against this version.` };
}

/**
 * Published-vs-pinned landscape drift for the scheduled probe: fires when the
 * npm registry serves a latest version other than the pin. Equality is the
 * only green state: an upgrade AND a downgrade (yank/refublish) both prompt a
 * re-audit.
 */
export function checkPublishedGenerator({ latest, pinned }) {
  if (typeof latest !== "string" || latest.trim() === "") {
    return { ok: false, diagnostic: `The npm registry did not serve an openapi-typescript version (got: ${JSON.stringify(latest)}); the drift probe cannot vouch for the records.` };
  }
  if (latest !== pinned) {
    return {
      ok: false,
      diagnostic: `Landscape drift: openapi-typescript ${latest} is now the latest published version; the pin records ${pinned}. ${REAUDIT_HINT}`,
    };
  }
  return { ok: true, diagnostic: `openapi-typescript ${pinned} is still the latest published version; no reassessment trigger.` };
}
