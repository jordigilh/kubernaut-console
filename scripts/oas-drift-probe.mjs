#!/usr/bin/env node
// Reassessment-trigger probe for the GENERATOR-LIMITATIONS records
// (issue #317): checks whether the npm registry has published an
// openapi-typescript version other than the one pinned in oas/pin.json.
// The pin's version is the version the records were audited against, so a
// NEWER latest (fix for either documented over-statement?) — and a downgrade
// (yank/republish) — both exit non-zero with the re-audit diagnostic.
//
// Intended for the scheduled workflow (.github/workflows/oas-generator-drift.yml)
// so a landscape change is flagged even when nobody touches the repo. Run
// manually from the repository root: node scripts/oas-drift-probe.mjs

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePin, pinnedGeneratorVersion, checkPublishedGenerator } from "./oas-reassessment.mjs";

function fail(message) {
  console.error(`oas-generator-drift: FAILED: ${message}`);
  process.exit(1);
}

const root = join(import.meta.dirname, "..");
const parsedPin = parsePin(readFileSync(join(root, "packages/ui-core/oas/pin.json"), "utf8"));
if (!parsedPin.ok) {
  fail(parsedPin.diagnostic);
}
const pin = parsedPin.pin;
const pinnedGenerator = pinnedGeneratorVersion(pin);
if (!pinnedGenerator.ok) {
  fail(pinnedGenerator.diagnostic);
}

// `npm view` keeps the registry URL, proxy and auth handling in npm itself
// (no hand-rolled fetch/timeout policy in this probe). NOTE: spawned by bare
// name — Windows (npm.cmd) is out of scope: the scheduled workflow runs on
// ubuntu-latest and the documented manual run is unix.
let latest;
try {
  latest = execFileSync("npm", ["view", "openapi-typescript", "version", "--registry", "https://registry.npmjs.org"], { cwd: root, encoding: "utf8" }).trim();
} catch (error) {
  fail(`could not query the npm registry for the latest openapi-typescript version: ${error.message}`);
}

const check = checkPublishedGenerator({ latest, pinned: pinnedGenerator.version });
if (!check.ok) {
  fail(check.diagnostic);
}
console.log(`oas-generator-drift: OK: ${check.diagnostic}`);
