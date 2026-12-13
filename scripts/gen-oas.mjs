#!/usr/bin/env node
// Generates the typed declarations from the vendored, pinned AF contract and
// prepends the GENERATOR-LIMITATIONS banner. Run via
// `pnpm --filter @kubernaut/ui-core run gen:oas` (cwd: packages/ui-core).
//
// The banner and the generator invocation are ONE deterministic pipeline:
// `verify:oas` reproduces both and byte-compares, so the committed
// declarations always carry the banner and always correspond to the vendored
// spec at pin.json's commit.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATOR_LIMITATIONS_BANNER } from "./oas-banner.mjs";
import { parsePin, pinnedGeneratorVersion, checkInstalledGenerator, readInstalledGeneratorVersion } from "./oas-reassessment.mjs";

const cwd = process.cwd(); // packages/ui-core when invoked through pnpm

// Generator drift guard (issue #317 reassessment trigger): refuse to
// regenerate with a generator other than the one pinned in oas/pin.json,
// because the GENERATOR-LIMITATIONS banner records were audited against the
// pinned version and gen:oas overwrites the declarations wholesale. The only
// escape hatch is the explicit re-audit flag below, for exactly the workflow
// the diagnostic prescribes.
const parsedPin = parsePin(readFileSync(join(cwd, "oas/pin.json"), "utf8"));
if (!parsedPin.ok) {
  console.error(`gen:oas REFUSED: ${parsedPin.diagnostic}`);
  process.exit(1);
}
const pin = parsedPin.pin;
const pinnedGenerator = pinnedGeneratorVersion(pin);
if (!pinnedGenerator.ok) {
  console.error(`gen:oas REFUSED: ${pinnedGenerator.diagnostic}`);
  process.exit(1);
}
const installedGenerator = readInstalledGeneratorVersion(cwd);
if (installedGenerator === undefined) {
  // Fail with the gate's voice even under OAS_ALLOW_GENERATOR_DRIFT: the
  // re-audit regeneration needs a real generator to run, and a missing or
  // corrupt install would otherwise die later as a raw ENOENT from cli.js.
  console.error(`gen:oas REFUSED: no resolvable openapi-typescript install under ${cwd} (missing or corrupt node_modules/openapi-typescript/package.json). Run pnpm install first.`);
  process.exit(1);
}
const installedCheck = checkInstalledGenerator({ installed: installedGenerator, pinned: pinnedGenerator.version });
if (!installedCheck.ok && process.env.OAS_ALLOW_GENERATOR_DRIFT !== "1") {
  console.error(`gen:oas REFUSED: ${installedCheck.diagnostic} To proceed with the re-audit regeneration itself, re-run with OAS_ALLOW_GENERATOR_DRIFT=1.`);
  process.exit(1);
}

const target = "src/console/rest-client/apifrontend-v1.gen.d.ts";
// The generator CLI: resolve the physical bin/cli.js (createRequire's
// exports-aware resolution maps the subpath oddly under pnpm; the bin file
// exists physically at the symlinked package root).
const cli = join(cwd, "node_modules/openapi-typescript/bin/cli.js");
execFileSync(process.execPath, [cli, "oas/apifrontend-v1.yaml", "-o", target], { cwd, stdio: "inherit" });
writeFileSync(target, `${GENERATOR_LIMITATIONS_BANNER}${readFileSync(target, "utf8")}`);
console.log(`gen:oas: ${target} regenerated with the GENERATOR-LIMITATIONS banner.`);
