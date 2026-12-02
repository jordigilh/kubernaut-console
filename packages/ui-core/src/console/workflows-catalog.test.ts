import { describe, expect, it } from "vitest";
import { actionTypeSummaries, catalogRows, filterCatalogRows } from "./workflows-catalog";
import type { WorkflowRecord } from "./workflows-read";

const records: WorkflowRecord[] = [
  { id: "wf-a", version: "2.3.1", name: "Expand persistent volume claim", description: "Resize", applicability: "StatefulSet with bound PVC", status: "Active", createdAt: "2026-01-01T00:00:00Z", actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" } },
  { id: "wf-b", version: "1.4.0", name: "Graceful restart", status: "Deprecated", createdAt: "2026-01-01T00:00:00Z", actionType: { name: "GracefulRestart" } },
  { id: "wf-c", version: "1.0.0", name: "Legacy node drain", status: "Archived", registeredAt: "2026-02-01T00:00:00Z" },
  { id: "wf-d", version: "3.0.0", name: "Increase memory limits", status: "Active", actionType: { name: "IncreaseMemoryLimits" } },
  { id: "wf-e", version: "1.0.0", name: "Second expand variant", status: "Active", actionType: { name: "ExpandPersistentVolumeClaim" } },
];

const rows = catalogRows(records);

describe("UT-CONSOLE-113-001: workflow catalog derivation", () => {
  it("derives one row per catalog record with supplied fields only", () => {
    expect(rows).toHaveLength(records.length);
    expect(rows[0]).toMatchObject({ id: "wf-a", version: "2.3.1", status: "Active", actionType: { name: "ExpandPersistentVolumeClaim" } });
    // A record with no action type contributes none; fields absent from the
    // row contract never appear on the row.
    expect(rows[2].actionType).toBeUndefined();
    expect("registeredAt" in rows[2]).toBe(false);
  });

  it("summarizes distinct action types with their supplying workflow versions", () => {
    const summaries = actionTypeSummaries(records);
    expect(summaries.map((summary) => summary.name)).toEqual(["ExpandPersistentVolumeClaim", "GracefulRestart", "IncreaseMemoryLimits"]);
    const expand = summaries[0];
    expect(expand.description).toBe("Resize the bound claim");
    expect(expand.workflows).toEqual([{ id: "wf-a", version: "2.3.1" }, { id: "wf-e", version: "1.0.0" }]);
    expect(summaries[1].description).toBeUndefined();
  });
});

describe("UT-CONSOLE-113-002: catalog filters narrow without ever broadening", () => {
  it("filters by status and case-insensitive id/name/action-type text", () => {
    expect(filterCatalogRows(rows, { status: "Deprecated" }).map((row) => row.id)).toEqual(["wf-b"]);
    expect(filterCatalogRows(rows, { text: "WF-A" }).map((row) => row.id)).toEqual(["wf-a"]);
    expect(filterCatalogRows(rows, { text: "graceful" }).map((row) => row.id)).toEqual(["wf-b"]);
    expect(filterCatalogRows(rows, { text: "expandpersistent" }).map((row) => row.id)).toEqual(["wf-a", "wf-e"]);
    expect(filterCatalogRows(rows, { status: "Active", text: "expandpersistent" }).map((row) => row.id)).toEqual(["wf-a", "wf-e"]);
  });

  it("yields a valid empty result instead of broadening scope", () => {
    // ASVS V5 / FedRAMP AC-3/AC-4 analog: an unmatched filter never widens to
    // the unfiltered set or another record.
    expect(filterCatalogRows(rows, { status: "Superseded" })).toEqual([]);
    expect(filterCatalogRows(rows, { text: "no-such-workflow" })).toEqual([]);
    expect(filterCatalogRows(rows, { status: "Deprecated", text: "expandpersistent" })).toEqual([]);
  });

  it("ignores empty and whitespace-only filter values", () => {
    for (const filters of [{ status: "" }, { status: "   " }, { text: "  " }, {}]) {
      expect(filterCatalogRows(rows, filters)).toHaveLength(rows.length);
    }
  });

  it("never mutates the input rows", () => {
    const before = JSON.stringify(rows);
    filterCatalogRows(rows, { status: "Active" });
    expect(JSON.stringify(rows)).toBe(before);
  });
});
