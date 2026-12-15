import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #271 CodeRabbit F1: the crash fallback used to live only in
// console/foundation.css, which the public styles entry never loads. A host
// importing `@kubernaut/ui-core/styles` (the umbrella) got the ErrorBoundary
// markup with no layout, colour or button sizing; a host following
// docs/design/console and importing only `console-foundation.css` would have
// lost it the moment the rules moved out. The unit tier pins both entry paths
// plus the export, because nothing in this repo consumes the public entry and
// only a test can catch the next regression.

const boundary = readFileSync(resolve(process.cwd(), "src/styles/error-boundary.css"), "utf8");
const foundation = readFileSync(resolve(process.cwd(), "src/console/foundation.css"), "utf8");
const libraryEntry = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const standaloneEntry = readFileSync(resolve(process.cwd(), "../standalone/src/index.css"), "utf8");
const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as {
  exports: Record<string, string>;
};

describe("crash fallback stylesheet reachability (#271 F1)", () => {
  it("keeps the fallback rules in the dedicated stylesheet", () => {
    expect(boundary).toMatch(/^\.kn-error-boundary\s*\{/m);
    expect(boundary).toMatch(/--knb-surface:/);
    // The in-shell reset must live here too, or the negative assertion below
    // starts failing for the wrong reason.
    expect(boundary).toMatch(/\.kn-foundation \.kn-error-boundary\s*\{[^}]*min-height:\s*0;/);
  });

  it("no longer styles the fallback from the shell stylesheet", () => {
    expect(foundation).not.toMatch(/\.kn-error-boundary\s*\{/);
    expect(foundation).not.toMatch(/--knb-/);
  });

  it("is reachable from the public umbrella entry, after the document reset", () => {
    // document-base.css.test.ts pins line 1; the fallback import sits after it.
    expect(libraryEntry.split("\n")[0]).toBe('@import "./styles/document-base.css";');
    expect(libraryEntry.split("\n")[1]).toBe('@import "./styles/error-boundary.css";');
  });

  it("is reachable from the documented shell entry", () => {
    // @import must precede the first rule or the browser drops it; comments
    // are allowed above it, so the positional check is against the first rule.
    const boundaryAt = foundation.indexOf('@import "../styles/error-boundary.css";');
    expect(boundaryAt).toBeGreaterThan(-1);
    expect(boundaryAt).toBeLessThan(foundation.indexOf(".kn-foundation {"));
  });

  it("is imported by the standalone app before its first rule", () => {
    // An @import after a rule is silently dropped by the browser, so the
    // position matters as much as the presence.
    const boundaryAt = standaloneEntry.indexOf("error-boundary.css");
    expect(boundaryAt).toBeGreaterThan(-1);
    expect(boundaryAt).toBeLessThan(standaloneEntry.indexOf(".kn-foundation-header-actions"));
  });

  it("is exported for embedders that import stylesheets directly", () => {
    expect(pkg.exports["./styles/error-boundary.css"]).toBe("./src/styles/error-boundary.css");
  });
});
