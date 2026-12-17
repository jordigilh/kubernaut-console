import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// #271: dropping the app-wide `@patternfly/react-core/dist/styles/base.css`
// import also dropped the document-level reset it carried. The UA body margin
// (8px) survived and pushed the /chat composer below a 720px viewport, which
// the browser tier caught as E2E-CONSOLE-175-001 ("the composer is not inside
// the viewport"). The unit tier pins the reset itself and both entrypoints'
// import order, so the gap cannot quietly return with a future stylesheet
// reshuffle.

const baseReset = readFileSync(resolve(process.cwd(), "src/styles/document-base.css"), "utf8");
const libraryEntry = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const standaloneEntry = readFileSync(resolve(process.cwd(), "../standalone/src/index.css"), "utf8");

describe("document base reset (#271)", () => {
  it("zeroes the UA body margin the shell's viewport math assumes", () => {
    expect(baseReset).toMatch(/html,\s*body\s*\{\s*margin:\s*0;/);
    expect(baseReset).toMatch(/body\s*\{\s*min-height:\s*100%;/);
  });

  it("is imported first by the library and standalone entrypoints", () => {
    expect(libraryEntry.split("\n")[0]).toBe('@import "./styles/document-base.css";');
    expect(standaloneEntry.split("\n")[0]).toBe('@import "@kubernaut/ui-core/styles/document-base.css";');
  });

  it("carries no UA or PatternFly palette, only the geometry reset", () => {
    expect(baseReset).not.toMatch(/--pf-/);
    expect(baseReset).not.toMatch(/(^|[^-])color:/);
  });
});
