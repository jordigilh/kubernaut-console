/** Synthetic presentation records, not API schemas or authorization evidence. */
export interface WorkflowKey { id: string; version: string }
interface Scoped { sourceScope: string }
/**
 * #113 catalog extensions: category, publication status, lastUpdated and
 * actionTypes are fixture-model fields for the synthetic catalog presentation
 * only. `status` is an authored publication label (Published/Deprecated/
 * Retired), never a lifecycle-health or readiness claim; `actionTypes` are
 * supplied records, and their count is a presentation count, not a computed
 * score. `lastUpdated` is an authored fixture value, never refreshed.
 */
export interface FixtureActionType { name: string; description?: string }
export interface FixtureWorkflow extends Scoped, WorkflowKey { name: string; description?: string; applicability?: string; action?: string; engine?: string; placement?: string; preconditions?: string; schema?: string; category?: string; status?: string; lastUpdated?: string; actionTypes?: readonly FixtureActionType[] }
export interface FixtureExecution extends Scoped { id: string; workflow: WorkflowKey & { name: string }; phase: string; target?: string; source?: string; startedAt?: string; endedAt?: string; duration?: string; failure?: string }
export interface FixtureAssessment extends Scoped { id: string; executionId: string; workflow: WorkflowKey; lifecycle: string; completeness?: string; reason?: string; components?: string; application?: string; effectiveness?: string; signal?: string; recovery?: string }
export interface FixtureWorkflowData { sourceScope: string; source: string; observedAt: string; workflows: readonly FixtureWorkflow[]; executions: readonly FixtureExecution[]; assessments: readonly FixtureAssessment[] }

export const workflowFixtures: FixtureWorkflowData = {
  sourceScope: "fixture-scope-a", source: "Synthetic workflow fixture", observedAt: "2026-01-01T00:00:00Z",
  workflows: [
    { sourceScope: "fixture-scope-a", id: "wf-fixture-01", version: "1.0.7", name: "Recorded workflow", description: "Synthetic definition", applicability: "Fixture example", action: "Recorded action" },
    { sourceScope: "fixture-scope-a", id: "wf-fixture-01", version: "1.0.0", name: "Earlier workflow", description: "Earlier synthetic definition" },
    // #113 synthetic catalog records: fixture-model fields only, authored
    // values, unique id+version pairs, same fixture scope.
    { sourceScope: "fixture-scope-a", id: "wf-fixture-02", version: "2.3.1", name: "Expand persistent volume claim", description: "Synthetic catalog record for a storage expansion workflow", applicability: "StatefulSet with bound PVC", category: "Storage", status: "Published", lastUpdated: "2026-01-01T00:00:00Z", actionTypes: [{ name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" }, { name: "WaitForVolumeExpansion" }] },
    { sourceScope: "fixture-scope-a", id: "wf-fixture-03", version: "1.4.0", name: "Graceful restart", description: "Synthetic catalog record for a workload restart workflow", applicability: "Deployment rolling restart", category: "Workload", status: "Published", lastUpdated: "2026-01-01T00:00:00Z", actionTypes: [{ name: "GracefulRestart" }] },
    { sourceScope: "fixture-scope-a", id: "wf-fixture-04", version: "0.9.2", name: "Relax pod disruption budget", description: "Synthetic catalog record for a availability-policy workflow", applicability: "PDB-constrained operations", category: "Availability", status: "Deprecated", lastUpdated: "2026-01-01T00:00:00Z", actionTypes: [{ name: "RelaxPDB", description: "Temporarily widen the budget" }] },
    { sourceScope: "fixture-scope-a", id: "wf-fixture-05", version: "3.0.0", name: "Increase memory limits", description: "Synthetic catalog record for a resource-tuning workflow", applicability: "Deployment with memory pressure", category: "Workload", status: "Published", lastUpdated: "2026-01-01T00:00:00Z", actionTypes: [{ name: "IncreaseMemoryLimits" }, { name: "WaitForStabilization" }] },
    { sourceScope: "fixture-scope-a", id: "wf-fixture-06", version: "1.0.0", name: "Legacy node drain", description: "Synthetic catalog record retained for history", applicability: "Not recorded", category: "Node", status: "Retired", lastUpdated: "2026-01-01T00:00:00Z" },
  ],
  executions: [{ sourceScope: "fixture-scope-a", id: "we-fixture-01", workflow: { id: "wf-fixture-01", version: "1.0.7", name: "Recorded execution snapshot" }, phase: "Completed", target: "Synthetic target" }],
  assessments: [{ sourceScope: "fixture-scope-a", id: "ea-fixture-01", executionId: "we-fixture-01", workflow: { id: "wf-fixture-01", version: "1.0.7" }, lifecycle: "Completed", completeness: "Full", application: "Confirmed", effectiveness: "0.00", signal: "Unresolved", recovery: "Not established" }],
};

const valid = (value: string) => Boolean(value && value.trim());
const same = (a: WorkflowKey, b: WorkflowKey) => a.id === b.id && a.version === b.version;
const inScope = (data: FixtureWorkflowData, scope: string) => valid(scope) && scope === data.sourceScope;

/** Every identity must be exact and unique, including across conflicting scopes. */
export function findWorkflow(data: FixtureWorkflowData, scope: string, key: WorkflowKey): FixtureWorkflow | undefined {
  if (!inScope(data, scope) || !valid(key.id) || !valid(key.version)) return undefined;
  const matches = data.workflows.filter((item) => same(item, key));
  return matches.length === 1 && matches[0].sourceScope === scope ? matches[0] : undefined;
}
export function findExecution(data: FixtureWorkflowData, scope: string, id: string): FixtureExecution | undefined {
  if (!inScope(data, scope) || !valid(id)) return undefined;
  const matches = data.executions.filter((item) => item.id === id);
  const record = matches.length === 1 ? matches[0] : undefined;
  return record && record.sourceScope === scope && valid(record.workflow.id) && valid(record.workflow.version) ? record : undefined;
}
export function findAssessment(data: FixtureWorkflowData, scope: string, id: string): FixtureAssessment | undefined {
  if (!inScope(data, scope) || !valid(id)) return undefined;
  const matches = data.assessments.filter((item) => item.id === id);
  const record = matches.length === 1 ? matches[0] : undefined;
  const execution = record && findExecution(data, scope, record.executionId);
  return record && record.sourceScope === scope && execution && same(record.workflow, execution.workflow) ? record : undefined;
}
/** Only an explicitly recorded unique assessment relationship can be opened. */
export function assessmentForExecution(data: FixtureWorkflowData, scope: string, executionId: string): FixtureAssessment | undefined {
  if (!findExecution(data, scope, executionId)) return undefined;
  const matches = data.assessments.filter((item) => item.executionId === executionId);
  return matches.length === 1 ? findAssessment(data, scope, matches[0].id) : undefined;
}
