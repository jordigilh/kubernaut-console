#!/usr/bin/env node
// Verifies the vendored OAS contract pin and the byte-reproducibility of the
// generated typed declarations. Run via
// `pnpm --filter @kubernaut/ui-core run verify:oas` (cwd: packages/ui-core).
//
// Checks, in order:
//  1. The committed declarations start with the GENERATOR-LIMITATIONS banner
//     (anchor check via oas-banner.mjs).
//  2. The vendored yaml's SHA-256 matches oas/pin.json `spec_sha256` (the
//     spec really is the one from the pinned upstream commit).
//  3. The installed openapi-typescript matches the version recorded in
//     oas/pin.json — the GENERATOR-LIMITATIONS records (issue #317) were
//     audited against that exact version, so ANY drift (up or down) fails
//     here and prompts a re-audit, even when the generator's output would
//     happen to stay byte-identical.
//  4. Regenerating the declarations through the same deterministic pipeline
//     as gen:oas (generator + banner) reproduces the committed file
//     byte-for-byte.
//
// NOTE: openapi-typescript's own `--check` flag was evaluated and REJECTED
// for check 4: it compares against the raw generator output, which would
// spuriously fail whenever the (deliberate) banner is present. This script
// applies the banner before comparing instead.
//
// Exits non-zero with a specific diagnostic on any mismatch.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERATOR_LIMITATIONS_BANNER, BANNER_ANCHOR } from "./oas-banner.mjs";
import { parsePin, pinnedGeneratorVersion, checkInstalledGenerator, readInstalledGeneratorVersion } from "./oas-reassessment.mjs";

const cwd = process.cwd(); // packages/ui-core when invoked through pnpm

function fail(message) {
  console.error(`verify:oas FAILED: ${message}`);
  process.exit(1);
}

const parsedPin = parsePin(readFileSync("oas/pin.json", "utf8"));
if (!parsedPin.ok) {
  fail(parsedPin.diagnostic);
}
const pin = parsedPin.pin;
const target = "src/console/rest-client/apifrontend-v1.gen.d.ts";
const committed = readFileSync(target);

// 1. Banner anchor.
if (!committed.subarray(0, BANNER_ANCHOR.length).equals(Buffer.from(BANNER_ANCHOR))) {
  fail(`${target} does not start with the GENERATOR-LIMITATIONS banner anchor. Run pnpm --filter @kubernaut/ui-core run gen:oas and commit the result.`);
}

// 2. Vendored spec identity.
const yamlSha = createHash("sha256").update(readFileSync("oas/apifrontend-v1.yaml")).digest("hex");
if (yamlSha !== pin.spec_sha256) {
  fail(`vendored apifrontend-v1.yaml sha256 ${yamlSha} != pin.json spec_sha256 ${pin.spec_sha256} (pin expects the spec from kubernaut@${pin.commit}). Re-vendor the spec or fix the pin.`);
}
console.log(`verify:oas: vendored spec sha256 matches pin.json (kubernaut@${pin.commit}).`);

// 3. Generator version pin — the #317 reassessment trigger: fail on ANY drift.
const pinnedGenerator = pinnedGeneratorVersion(pin);
if (!pinnedGenerator.ok) {
  fail(pinnedGenerator.diagnostic);
}
const installedGenerator = readInstalledGeneratorVersion(cwd);
const installedCheck = checkInstalledGenerator({ installed: installedGenerator, pinned: pinnedGenerator.version });
if (!installedCheck.ok) {
  fail(installedCheck.diagnostic);
}
console.log(`verify:oas: ${installedCheck.diagnostic}`);

// 4. Byte-reproducible generation through the gen pipeline (banner included).
const scratch = mkdtempSync(join(tmpdir(), "verify-oas-"));
try {
  const generatedPath = join(scratch, "apifrontend-v1.gen.d.ts");
  const cli = join(cwd, "node_modules/openapi-typescript/bin/cli.js");
  execFileSync(process.execPath, [cli, "oas/apifrontend-v1.yaml", "-o", generatedPath], { cwd, stdio: ["ignore", "ignore", "inherit"] });
  writeFileSync(generatedPath, `${GENERATOR_LIMITATIONS_BANNER}${readFileSync(generatedPath, "utf8")}`);
  const regenerated = readFileSync(generatedPath);
  if (!regenerated.equals(committed)) {
    // NOTE: cleanup runs explicitly here — fail() exits without unwinding,
    // so the finally below would not run on this path.
    rmSync(scratch, { recursive: true, force: true });
    fail(`regenerating gen:oas output does not reproduce the committed ${target}. Either the committed declarations are stale, or the generator version changed (pin.json records openapi-typescript ${pin["openapi-typescript"]}). Run gen:oas, review the diff, and commit.`);
  }
  console.log("verify:oas: gen:oas output reproduces the committed declarations byte-for-byte.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log("verify:oas: OK.");
