// Reassessment-gate unit tests for the #317 GENERATOR-LIMITATIONS records:
// the pinned-generator drift logic is the control that keeps the
// documented openapi-typescript over-statements trustworthy (a record is only
// valid while the generator stays the audited version — issue #317's
// reassessment trigger). Business behavior, contract-integrity control
// (DD-API-001 / FedRAMP configuration-management: contract artifacts are
// always the audited, reproducible ones). The pure module lives at the
// repository root because verify:oas, gen:oas and the scheduled drift probe
// all share it.

import { describe, expect, it } from "vitest";
import {
  parsePin,
  pinnedGeneratorVersion,
  checkInstalledGenerator,
  checkPublishedGenerator,
  readInstalledGeneratorVersion,
} from "../../../../../scripts/oas-reassessment.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url)); // .../packages/ui-core/src/console/rest-client
const repoRoot = join(here, "../../../../../");

// The REAL current pin (kept in sync with packages/ui-core/oas/pin.json —
// the fixture's role is a well-formed pin shape, but it also vouches for
// provenance, so it must not lag the actual pin).
const CURRENT_PIN = {
  repo: "jordigilh/kubernaut",
  path: "api/apifrontend/openapi/apifrontend-v1.yaml",
  commit: "51e97aafed751ac48f76a1c5a9f0a6172e9f64f9",
  spec_sha256: "a600e37da1019019a134920ca0c36766152840c40a106af019475a7719389dd6",
  "openapi-typescript": "7.13.0",
};

describe("pinnedGeneratorVersion", () => {
  it("resolves the generator version recorded in the real pin.json", () => {
    const resolved = pinnedGeneratorVersion({ ...CURRENT_PIN });
    expect(resolved.ok).toBe(true);
    expect(resolved.version).toBe("7.13.0");
  });

  it("refuses a pin without a generator version, pointing at the #317 records dependency", () => {
    const { "openapi-typescript": strippedGenerator, ...stripped } = CURRENT_PIN; // eslint-disable-line @typescript-eslint/no-unused-vars
    const resolved = pinnedGeneratorVersion(stripped);
    expect(resolved.ok).toBe(false);
    expect(resolved.diagnostic).toContain("openapi-typescript");
    expect(resolved.diagnostic).toContain("317");
  });

  it("refuses a non-object pin with a fixable diagnostic", () => {
    const resolved = pinnedGeneratorVersion(null);
    expect(resolved.ok).toBe(false);
    expect(resolved.diagnostic).toContain("pin.json");
  });
});

describe("checkInstalledGenerator (the verify:oas/gen:oas gate)", () => {
  it("passes when the installed generator is exactly the pinned one", () => {
    const check = checkInstalledGenerator({ installed: "7.13.0", pinned: "7.13.0" });
    expect(check.ok).toBe(true);
  });

  it("fails a dependency UPGRADE with the re-audit diagnostic (the #317 trigger)", () => {
    const check = checkInstalledGenerator({ installed: "7.14.0", pinned: "7.13.0" });
    expect(check.ok).toBe(false);
    expect(check.diagnostic).toContain("Generator drift");
    expect(check.diagnostic).toContain("7.14.0");
    expect(check.diagnostic).toContain("7.13.0");
    expect(check.diagnostic).toContain("GENERATOR-LIMITATIONS");
    expect(check.diagnostic).toContain("317");
    // The gate guards the runtime-enforcement lanes (AC-6 record 1, the
    // narrowing-guard record 3): a rush to delete them is checked by the
    // diagnostic itself.
    expect(check.diagnostic).toContain("investigations-read.ts (record 1) or a2a-status-client.ts's narrowing guards (record 3) STAYS");
  });

  it("fails a downgrade and a patch-level drift too — the records name an exact version", () => {
    expect(checkInstalledGenerator({ installed: "7.12.0", pinned: "7.13.0" }).ok).toBe(false);
    expect(checkInstalledGenerator({ installed: "7.13.1", pinned: "7.13.0" }).ok).toBe(false);
  });

  it("fails a missing installed version instead of waving anything through", () => {
    expect(checkInstalledGenerator({ installed: "", pinned: "7.13.0" }).ok).toBe(false);
    expect(checkInstalledGenerator({ pinned: "7.13.0" }).ok).toBe(false);
  });
});

describe("checkPublishedGenerator (the scheduled landscape probe)", () => {
  it("passes while npm's latest is the pinned version", () => {
    const check = checkPublishedGenerator({ latest: "7.13.0", pinned: "7.13.0" });
    expect(check.ok).toBe(true);
    expect(check.diagnostic).toContain("no reassessment trigger");
  });

  it("fails when a newer version is published, with the re-audit diagnostic", () => {
    const check = checkPublishedGenerator({ latest: "7.14.0", pinned: "7.13.0" });
    expect(check.ok).toBe(false);
    expect(check.diagnostic).toContain("Landscape drift");
    expect(check.diagnostic).toContain("317");
  });

  it("fails a yank/republish (latest older than the pin) — both directions prompt re-audit", () => {
    expect(checkPublishedGenerator({ latest: "7.12.0", pinned: "7.13.0" }).ok).toBe(false);
  });

  it("fails an unreachable registry rather than vouching for the records", () => {
    expect(checkPublishedGenerator({ latest: "", pinned: "7.13.0" }).ok).toBe(false);
  });
});

describe("parsePin (fail-closed pin handling)", () => {
  it("accepts the real pin.json text and yields its object", () => {
    const parsed = parsePin(readFileSync(join(repoRoot, "packages/ui-core/oas/pin.json"), "utf8"));
    expect(parsed.ok).toBe(true);
    expect(parsed.pin["openapi-typescript"]).toBe("7.13.0");
  });

  it("keeps the CURRENT_PIN fixture in sync with the real pin.json (the whole fixture, not two fields)", () => {
    const parsed = parsePin(readFileSync(join(repoRoot, "packages/ui-core/oas/pin.json"), "utf8"));
    expect(parsed.ok).toBe(true);
    // A pin bump that leaves any fixture field stale fails here.
    expect(parsed.pin).toMatchObject(CURRENT_PIN);
  });

  it("refuses syntax-broken JSON with the diagnostic voice, not a stack trace", () => {
    const parsed = parsePin("{ not json");
    expect(parsed.ok).toBe(false);
    expect(parsed.diagnostic).toContain("not valid JSON");
  });

  it("refuses non-object pins (array and bare string)", () => {
    expect(parsePin("[]").ok).toBe(false);
    expect(parsePin('"7.13.0"').ok).toBe(false);
    expect(parsePin("[]").diagnostic).toContain("JSON object");
  });
});

describe("gen:oas drift refusal (end-to-end on a stubbed tree)", () => {
  // gen:oas must refuse to regenerate when the installed generator differs
  // from the pin, and must proceed for the re-audit when
  // OAS_ALLOW_GENERATOR_DRIFT=1. Run against a temp copy with a stubbed
  // generator CLI so the gate behavior is exercised without the real tools.
  const genScript = join(repoRoot, "scripts/gen-oas.mjs");

  it("refuses on drift without the re-audit flag, proceeds with it", () => {
    const dir = mkdtempSync(join(tmpdir(), "gen-oas-gate-"));
    try {
      writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
      mkdirSync(join(dir, "oas"), { recursive: true });
      mkdirSync(join(dir, "node_modules/openapi-typescript/bin"), { recursive: true });
      mkdirSync(join(dir, "src/console/rest-client"), { recursive: true });
      writeFileSync(join(dir, "oas/pin.json"), JSON.stringify({ "openapi-typescript": "7.13.0" }));
      writeFileSync(join(dir, "oas/apifrontend-v1.yaml"), "stub: spec");
      writeFileSync(
        join(dir, "node_modules/openapi-typescript/package.json"),
        JSON.stringify({ version: "9.9.9" }),
      );
      // Stub CLI: copy the input to the -o target, like the real generator.
      writeFileSync(
        join(dir, "node_modules/openapi-typescript/bin/cli.js"),
        "require('node:fs').copyFileSync(process.argv[2], process.argv[4]);\n",
      );

      const refused = spawnSync(process.execPath, [genScript], {
        cwd: dir,
        encoding: "utf8",
        // Neutralize a machine-global escape flag so the refusal is real.
        env: { ...process.env, OAS_ALLOW_GENERATOR_DRIFT: "" },
      });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("gen:oas REFUSED");
      expect(refused.stderr).toContain("Generator drift");
      expect(refused.stderr).toContain("OAS_ALLOW_GENERATOR_DRIFT=1");

      const allowed = spawnSync(process.execPath, [genScript], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, OAS_ALLOW_GENERATOR_DRIFT: "1" },
      });
      expect(allowed.status).toBe(0);
      const regenerated = readFileSync(join(dir, "src/console/rest-client/apifrontend-v1.gen.d.ts"), "utf8");
      expect(regenerated).toContain("GENERATOR-LIMITATIONS BEGIN");
      expect(regenerated).toContain("stub: spec");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
  it("refuses an install whose version is blank even with the re-audit flag (CodeRabbit finding, PR #320)", () => {
    // The exact scenario from the review: a corrupt install recording
    // version "  " must NOT be overridable via OAS_ALLOW_GENERATOR_DRIFT.
    const dir = mkdtempSync(join(tmpdir(), "gen-oas-blankflag-"));
    try {
      mkdirSync(join(dir, "oas"), { recursive: true });
      mkdirSync(join(dir, "node_modules/openapi-typescript"), { recursive: true });
      writeFileSync(join(dir, "oas/pin.json"), JSON.stringify({ "openapi-typescript": "7.13.0" }));
      writeFileSync(join(dir, "node_modules/openapi-typescript/package.json"), JSON.stringify({ version: "  " }));
      const r = spawnSync(process.execPath, [genScript], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, OAS_ALLOW_GENERATOR_DRIFT: "1" },
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("gen:oas REFUSED");
      expect(r.stderr).toContain("no resolvable openapi-typescript install");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
  it("refuses with a pointed diagnostic when no generator install resolves, even with the re-audit flag", () => {
    const dir = mkdtempSync(join(tmpdir(), "gen-oas-noinstall-"));
    try {
      mkdirSync(join(dir, "oas"), { recursive: true });
      writeFileSync(join(dir, "oas/pin.json"), JSON.stringify({ "openapi-typescript": "7.13.0" }));
      const r = spawnSync(process.execPath, [genScript], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, OAS_ALLOW_GENERATOR_DRIFT: "1" },
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("gen:oas REFUSED");
      expect(r.stderr).toContain("no resolvable openapi-typescript install");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("readInstalledGeneratorVersion (fail-closed install read)", () => {
  it("refuses to throw on a missing install, surfacing undefined for the gate diagnostic", () => {
    // The gate then fails with checkInstalledGenerator's "Cannot resolve the
    // installed openapi-typescript version" diagnostic instead of a raw
    // ENOENT stack trace (unattended probe / fresh-clone ergonomics).
    expect(readInstalledGeneratorVersion(join(tmpdir(), "surely-absent-dir"))).toBeUndefined();
  });

  it("treats an empty or whitespace version as unresolvable (gen:oas must refuse even under the override)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gen-oas-blankver-"));
    try {
      mkdirSync(join(dir, "node_modules/openapi-typescript"), { recursive: true });
      writeFileSync(join(dir, "node_modules/openapi-typescript/package.json"), JSON.stringify({ version: "   " }));
      expect(readInstalledGeneratorVersion(dir)).toBeUndefined();
      // Non-string types (e.g. 123) are equally unresolvable.
      writeFileSync(join(dir, "node_modules/openapi-typescript/package.json"), JSON.stringify({ version: 123 }));
      expect(readInstalledGeneratorVersion(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the version from the real install", () => {
    expect(readInstalledGeneratorVersion(join(repoRoot, "packages/ui-core"))).toBe("7.13.0");
  });
});

describe("verify:oas pipeline gate (end-to-end)", () => {
  // The committed contract artifacts must be self-consistent: banner, spec
  // pin, generator pin and byte-reproducible generation all hold at once.
  // ~1s: the generator runs from the scratch directory.
  it("verifies the committed generated declarations against the pinned spec and generator", () => {
    const stdout = execFileSync(process.execPath, ["../../scripts/verify-oas.mjs"], {
      cwd: join(repoRoot, "packages/ui-core"),
      encoding: "utf8",
    });
    expect(stdout).toContain("vendored spec sha256 matches pin.json");
    expect(stdout).toContain("openapi-typescript 7.13.0 matches the pin");
    expect(stdout).toContain("reproduces the committed declarations byte-for-byte");
    expect(stdout).toContain("verify:oas: OK.");
  }, 30_000);
});
