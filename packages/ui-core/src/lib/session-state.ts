import type { ChatMessage } from "../hooks/useChat";

export type ChatStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * #294 (ADR-011): these slot names key the owner's in-memory
 * `PageChatSession` seam — never `sessionStorage`. The legacy tab-global
 * `sessionStorage` keys (`kubernaut-console-messages`,
 * `kubernaut-console-context`, `kubernaut-pending-context`,
 * `kubernaut-console-phase`, `kubernaut-console-workflow-resolved`) were
 * deleted with the depreciated standalone chat path and have no reader or
 * writer left in the codebase.
 */
const PHASE_SLOT = "phase";
const WORKFLOW_RESOLVED_SLOT = "workflow-resolved";

const VALID_PHASES = new Set<ChatMessage["phase"]>([
  "investigation",
  "decision",
  "remediation",
  "verifying",
  "failed",
  "timed_out",
  "complete",
]);

export function loadPersistedPhase(storage: ChatStorage): ChatMessage["phase"] | undefined {
  try {
    const raw = storage.getItem(PHASE_SLOT);
    if (!raw) return undefined;
    // Owner state can be seeded from restored/other origins: an invalid
    // phase string must not flow unvalidated into phase-gating logic
    // (isPastDecisionPhase).
    return VALID_PHASES.has(raw as ChatMessage["phase"]) ? (raw as ChatMessage["phase"]) : undefined;
  } catch {
    return undefined;
  }
}

export function savePersistedPhase(phase: ChatMessage["phase"] | undefined, storage: ChatStorage): void {
  try {
    if (phase) {
      storage.setItem(PHASE_SLOT, phase);
    } else {
      storage.removeItem(PHASE_SLOT);
    }
  } catch {
    // Storage unavailable
  }
}

export function loadWorkflowResolvedIds(storage: ChatStorage): Set<string> {
  try {
    const raw = storage.getItem(WORKFLOW_RESOLVED_SLOT);
    if (!raw) return new Set();
    const ids = JSON.parse(raw) as unknown;
    // Seeded content can be tampered: validate the parsed shape before
    // treating it as a string list.
    if (!Array.isArray(ids)) return new Set();
    return new Set(ids.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}

export function markWorkflowResolved(rrId: string, storage: ChatStorage): void {
  try {
    const ids = loadWorkflowResolvedIds(storage);
    ids.add(rrId);
    storage.setItem(WORKFLOW_RESOLVED_SLOT, JSON.stringify([...ids]));
  } catch {
    // Storage unavailable
  }
}

export function isWorkflowResolved(rrId: string | undefined, storage: ChatStorage): boolean {
  if (!rrId) return false;
  return loadWorkflowResolvedIds(storage).has(rrId);
}

/** Phases where workflow execute/dismiss/escalate must not be offered. */
export function isPastDecisionPhase(phase: ChatMessage["phase"] | undefined): boolean {
  if (!phase) return false;
  return phase !== "investigation" && phase !== "decision";
}
