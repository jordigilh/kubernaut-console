// #113 Workflows catalog presentation model.
//
// Pure derivation over the workflow catalog records supplied by the read
// adapter (kubernaut#2751 contract): catalog rows, an action-types summary,
// and ordinary loaded-page filters. This is presentation only — not an API
// schema, not a paging/search contract, and never a computed score. Filters
// narrow the loaded page; a filter with no matches is a valid empty result
// ("No results"), never a reason to broaden scope or fall back to the
// unfiltered list.

import type { WorkflowRecord } from "./workflows-read";

/** Minimal structural shape a catalog record must supply. */
export type CatalogWorkflow = Pick<WorkflowRecord, "id" | "version" | "name" | "description" | "applicability" | "status" | "createdAt" | "actionType">;

/** One catalog row per workflow version record. */
export interface WorkflowCatalogRow {
  id: string;
  version: string;
  name: string;
  description?: string;
  applicability?: string;
  /** Authoritative publication/lifecycle label (CRD catalogStatus enum). */
  status?: string;
  /** Authoritative creation timestamp; displayed verbatim, never refreshed. */
  createdAt?: string;
  /** The workflow's single supplied action type, when stored. */
  actionType?: { name: string; description?: string };
}

/** Distinct action type and the workflow versions that supply it. */
export interface ActionTypeSummary {
  name: string;
  description?: string;
  workflows: readonly { id: string; version: string }[];
}

export interface WorkflowCatalogFilters {
  status?: string;
  /** Case-insensitive substring match on workflow ID, name or action type. */
  text?: string;
}

const present = (value?: string) => Boolean(value && value.trim());

/** Rows for the supplied catalog records, in supplied order. */
export function catalogRows(workflows: readonly CatalogWorkflow[]): readonly WorkflowCatalogRow[] {
  return workflows.map((workflow) => ({
    id: workflow.id,
    version: workflow.version,
    name: workflow.name,
    description: workflow.description,
    applicability: workflow.applicability,
    status: workflow.status,
    createdAt: workflow.createdAt,
    actionType: workflow.actionType ? { name: workflow.actionType.name, ...(workflow.actionType.description !== undefined ? { description: workflow.actionType.description } : {}) } : undefined,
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
    if (present(filters.status) && row.status !== filters.status) return false;
    if (present(filters.text)) {
      const needle = filters.text!.trim().toLowerCase();
      const inId = row.id.toLowerCase().includes(needle);
      const inName = row.name.toLowerCase().includes(needle);
      const inActionType = row.actionType?.name.toLowerCase().includes(needle) ?? false;
      if (!inId && !inName && !inActionType) return false;
    }
    return true;
  });
}

/**
 * Distinct action types across the supplied records, in first-record order
 * (the contract supplies exactly one actionType per workflow). A workflow
 * with no stored action type contributes nothing.
 */
export function actionTypeSummaries(workflows: readonly CatalogWorkflow[]): readonly ActionTypeSummary[] {
  // Mutable internal builder; the returned ActionTypeSummary stays readonly.
  const summaries = new Map<string, ActionTypeSummary & { workflows: { id: string; version: string }[] }>();
  for (const workflow of workflows) {
    const actionType = workflow.actionType;
    if (!actionType) continue;
    const key = { id: workflow.id, version: workflow.version };
    const existing = summaries.get(actionType.name);
    if (existing) {
      if (actionType.description && !existing.description) existing.description = actionType.description;
      existing.workflows.push(key);
    } else {
      summaries.set(actionType.name, { name: actionType.name, description: actionType.description, workflows: [key] });
    }
  }
  return [...summaries.values()];
}
