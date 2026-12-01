import { describe, expect, it } from "vitest";
import { actionTypeSummaries, catalogRows, filterCatalogRows } from "./workflows-catalog";
import { findWorkflow, workflowFixtures, type FixtureWorkflow } from "./workflow-fixtures";

const scoped = workflowFixtures.workflows.filter(
  (item) => findWorkflow(workflowFixtures, workflowFixtures.sourceScope, item) === item,
);
const rows = catalogRows(scoped);

describe("UT-CONSOLE-113-001: workflow catalog derivation", () => {
  it("derives one row per in-scope workflow version with supplied fields only", () => {
    expect(rows).toHaveLength(workflowFixtures.workflows.length);
    const expand = rows.find((row) => row.id === "wf-fixture-02")!;
    expect(expand).toMatchObject({ version: "2.3.1", category: "Storage", status: "Published", actionTypeCount: 2 });
    // A workflow with no action types has a zero count, never a fabricated one.
    expect(rows.find((row) => row.id === "wf-fixture-06")!.actionTypeCount).toBe(0);
    // Contract-required fields surface even when unsupplied.
    const legacy = rows.find((row) => row.id === "wf-fixture-01" && row.version === "1.0.0")!;
    expect(legacy.description).toBe("Earlier synthetic definition");
    expect(legacy.applicability).toBeUndefined();
  });

  it("summarizes distinct action types with their supplying workflow versions", () => {
    const summaries = actionTypeSummaries(scoped);
    const graceful = summaries.find((summary) => summary.name === "GracefulRestart")!;
    expect(graceful.workflows).toEqual([{ id: "wf-fixture-03", version: "1.4.0" }]);
    const expand = summaries.find((summary) => summary.name === "ExpandPersistentVolumeClaim")!;
    expect(expand.description).toBe("Resize the bound claim");
    expect(summaries.find((summary) => summary.name === "IncreaseMemoryLimits")!.workflows).toHaveLength(1);
  });

  it("merges descriptions across workflows sharing an action type name", () => {
    const shared: FixtureWorkflow[] = [
      { sourceScope: "fixture-scope-a", id: "wf-a", version: "1.0.0", name: "A", actionTypes: [{ name: "Shared" }] },
      { sourceScope: "fixture-scope-a", id: "wf-b", version: "1.0.0", name: "B", actionTypes: [{ name: "Shared", description: "Supplied later" }] },
    ];
    const [summary] = actionTypeSummaries(shared);
    expect(summary.name).toBe("Shared");
    expect(summary.description).toBe("Supplied later");
    expect(summary.workflows).toEqual([{ id: "wf-a", version: "1.0.0" }, { id: "wf-b", version: "1.0.0" }]);
  });
});

describe("UT-CONSOLE-113-002: catalog filters narrow without ever broadening", () => {
  it("filters by category, status and case-insensitive id/name text", () => {
    expect(filterCatalogRows(rows, { category: "Storage" }).map((row) => row.id)).toEqual(["wf-fixture-02"]);
    expect(filterCatalogRows(rows, { status: "Deprecated" }).map((row) => row.id)).toEqual(["wf-fixture-04"]);
    expect(filterCatalogRows(rows, { text: "WF-FIXTURE-05" }).map((row) => row.id)).toEqual(["wf-fixture-05"]);
    expect(filterCatalogRows(rows, { text: "graceful" }).map((row) => row.id)).toEqual(["wf-fixture-03"]);
    expect(filterCatalogRows(rows, { category: "Workload", status: "Published" }).map((row) => row.id)).toEqual(["wf-fixture-03", "wf-fixture-05"]);
  });

  it("yields a valid empty result instead of broadening scope", () => {
    // ASVS V5 / FedRAMP AC-3/AC-4 analog: an unmatched filter never widens to
    // the unfiltered set or another record.
    expect(filterCatalogRows(rows, { category: "No such category" })).toEqual([]);
    expect(filterCatalogRows(rows, { status: "No such status" })).toEqual([]);
    expect(filterCatalogRows(rows, { text: "no-such-workflow" })).toEqual([]);
    expect(filterCatalogRows(rows, { category: "Storage", text: "graceful" })).toEqual([]);
  });

  it("ignores empty and whitespace-only filter values", () => {
    for (const filters of [{ category: "" }, { category: "   " }, { status: "" }, { text: "  " }, {}]) {
      expect(filterCatalogRows(rows, filters)).toHaveLength(rows.length);
    }
  });

  it("never mutates the input rows", () => {
    const before = JSON.stringify(rows);
    filterCatalogRows(rows, { category: "Storage" });
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe("UT-CONSOLE-113-003: appended fixture records keep scope and uniqueness invariants", () => {
  it("keeps every catalog record findable in the fixture scope (guards append-only fixture extension)", () => {
    for (const workflow of workflowFixtures.workflows) {
      expect(findWorkflow(workflowFixtures, workflowFixtures.sourceScope, workflow)).toBe(workflow as FixtureWorkflow);
    }
  });
});
