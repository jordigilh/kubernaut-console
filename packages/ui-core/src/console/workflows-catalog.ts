// #113 Workflows catalog presentation model.
//
// Pure derivation over the synthetic fixture records: catalog rows, an
// action-types summary, and ordinary loaded-page filters. This is fixture
// presentation only — not an API schema, not a paging/search contract, and
// never a computed score. Filters narrow the loaded synthetic set; a filter
// with no matches is a valid empty result ("No results"), never a reason to
// broaden scope or fall back to the unfiltered list.

import type { FixtureWorkflow, WorkflowKey } from "./workflow-fixtures";

/** One catalog row per unique in-scope workflow version record. */
export interface WorkflowCatalogRow {
  id: string;
  version: string;
  name: string;
  description?: string;
  applicability?: string;
  category?: string;
  /** Authored fixture publication label (Published/Deprecated/Retired). */
  status?: string;
  /** Authored fixture value; never refreshed to manufacture freshness. */
  lastUpdated?: string;
  /** Presentation count of supplied action-type records, not a score. */
  actionTypeCount: number;
}

/** Distinct supplied action type and the workflow versions that supply it. */
export interface ActionTypeSummary {
  name: string;
  description?: string;
  workflows: readonly WorkflowKey[];
}

export interface WorkflowCatalogFilters {
  category?: string;
  status?: string;
  /** Case-insensitive substring match on workflow ID or name. */
  text?: string;
}

const present = (value?: string) => Boolean(value && value.trim());

/** Rows for the supplied in-scope workflow records, in fixture order. */
export function catalogRows(workflows: readonly FixtureWorkflow[]): readonly WorkflowCatalogRow[] {
  return workflows.map((workflow) => ({
    id: workflow.id,
    version: workflow.version,
    name: workflow.name,
    description: workflow.description,
    applicability: workflow.applicability,
    category: workflow.category,
    status: workflow.status,
    lastUpdated: workflow.lastUpdated,
    actionTypeCount: workflow.actionTypes?.length ?? 0,
  }));
}

/**
 * Apply the ordinary loaded-page filters. An empty/absent filter value is
 * ignored; a present value that matches nothing yields a valid empty list —
 * filters never broaden scope or substitute the unfiltered set.
 */
export function filterCatalogRows(
  rows: readonly WorkflowCatalogRow[],
  filters: WorkflowCatalogFilters,
): readonly WorkflowCatalogRow[] {
  return rows.filter((row) => {
    if (present(filters.category) && row.category !== filters.category) return false;
    if (present(filters.status) && row.status !== filters.status) return false;
    if (present(filters.text)) {
      const needle = filters.text!.trim().toLowerCase();
      const inId = row.id.toLowerCase().includes(needle);
      const inName = row.name.toLowerCase().includes(needle);
      if (!inId && !inName) return false;
    }
    return true;
  });
}

/**
 * Distinct action types across the supplied in-scope workflow records, in
 * first-record order. Only supplied records are summarized; a workflow with
 * no action types contributes nothing (its count is zero, not fabricated).
 */
export function actionTypeSummaries(workflows: readonly FixtureWorkflow[]): readonly ActionTypeSummary[] {
  const summaries = new Map<string, ActionTypeSummary & { workflows: WorkflowKey[] }>();
  for (const workflow of workflows) {
    for (const actionType of workflow.actionTypes ?? []) {
      const key: WorkflowKey = { id: workflow.id, version: workflow.version };
      const existing = summaries.get(actionType.name);
      if (existing) {
        if (actionType.description && !existing.description) existing.description = actionType.description;
        existing.workflows.push(key);
      } else {
        summaries.set(actionType.name, { name: actionType.name, description: actionType.description, workflows: [key] });
      }
    }
  }
  return [...summaries.values()];
}
