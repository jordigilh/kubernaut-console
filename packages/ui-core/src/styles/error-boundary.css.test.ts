import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #271 CodeRabbit F1: the crash fallback used to live only in
// console/foundation.css, which the public styles entry never loads. A host
// importing `@kubernaut/ui-core/styles` (the umbrella) got the ErrorBoundary
// markup with no layout, colour or button sizing; a host following
// docs/design/console and importing only `console-foundation.css` would have
// lost it the moment the rules moved out. The unit tier pins both entry paths
// plus the export: Storybook consumes the umbrella, which is why it renders
// the styled fallback, and no browser lane covers the umbrella path.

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
    // The fallback claims 100dvh, so the documented entry must carry the
    // document reset too — otherwise the UA body margin scrolls the page.
    const resetAt = foundation.indexOf('@import "../styles/document-base.css";');
    expect(resetAt).toBeGreaterThan(-1);
    expect(resetAt).toBeLessThan(boundaryAt);
  });

  it("reaches the standalone app through the shell entry it already loads", () => {
    // The app imports console-foundation.css, which is the file that carries
    // the @import — so the fallback arrives without a second, dead copy in
    // the standalone entry.
    expect(standaloneEntry).toContain('@import "@kubernaut/ui-core/styles/console-foundation.css";');
    expect(standaloneEntry).not.toContain("error-boundary.css");
  });

  it("is exported for embedders that import stylesheets directly", () => {
    expect(pkg.exports["./styles/error-boundary.css"]).toBe("./src/styles/error-boundary.css");
  });
});
