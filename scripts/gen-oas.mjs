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

const cwd = process.cwd(); // packages/ui-core when invoked through pnpm

const target = "src/console/rest-client/apifrontend-v1.gen.d.ts";
// The generator CLI: resolve the physical bin/cli.js (createRequire's
// exports-aware resolution maps the subpath oddly under pnpm; the bin file
// exists physically at the symlinked package root).
const cli = join(cwd, "node_modules/openapi-typescript/bin/cli.js");
execFileSync(process.execPath, [cli, "oas/apifrontend-v1.yaml", "-o", target], { cwd, stdio: "inherit" });
writeFileSync(target, `${GENERATOR_LIMITATIONS_BANNER}${readFileSync(target, "utf8")}`);
console.log(`gen:oas: ${target} regenerated with the GENERATOR-LIMITATIONS banner.`);
