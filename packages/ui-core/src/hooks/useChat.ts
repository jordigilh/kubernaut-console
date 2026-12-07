import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { mockStreamA2A } from "../lib/a2a-mock";
import type { A2AEvent, DataPart, StatusUpdateEvent } from "../lib/a2a-types";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import {
  clearConsoleSessionState,
  CONSOLE_CONTEXT_KEY,
  CONSOLE_MESSAGES_KEY,
  CONSOLE_PENDING_CONTEXT_KEY,
  loadPersistedPhase,
  savePersistedPhase,
  type ChatStorage,
} from "../lib/session-state";
import type { PageChatSession } from "../lib/page-chat-session";
import type { ChatHistoryStore, RestoredChatHistory } from "../lib/chat-history-store";
import { maxChatPhase } from "../lib/phase-rank";
import { isRecord } from "../lib/type-guards";
import { isInvestigationSummary, type InvestigationSummary } from "../lib/schemas/investigation-summary";

const USE_MOCK = import.meta.env.VITE_MOCK_A2A === "true";

/**
 * Build a Kind/Name resource display string, guarding against double-prefixing.
 * If `target` already contains "/" it is assumed to be Kind/Name and returned as-is.
 */
export function formatResourceDisplay(kind: string | undefined, target: string): string {
  if (target.includes("/") || !kind) return target;
  return `${kind}/${target}`;
}

/**
 * Extract namespace from an RCA payload using only explicit server-provided fields.
 * The parenthesized format ("target (namespace)") is supported for backward compat.
 */
export function parseRcaNamespace(
  target: string,
  explicitNamespace: string | undefined,
  rcaNamespace: string | undefined,
): string | undefined {
  const parenMatch = target.match(/\(([^)]+)\)/);
  const parenNs = parenMatch ? parenMatch[1] : undefined;
  return explicitNamespace || rcaNamespace || parenNs || undefined;
}

export interface ThinkingEntry {
  id: string;
  type: "reasoning" | "reasoning_content" | "status" | "investigation" | "preflight" | "tool_call";
  text: string;
  redacted?: boolean;
}

export interface RCAData {
  severity: string;
  confidence: number;
  causalChain: string[];
  target: string;
  toolCallsCount: number;
  llmTurns: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  tokenMetricsAvailable?: boolean;
  metricsPending?: boolean;
  summary: string;
  rrId?: string;
  signalName?: string;
  namespace?: string;
  clusterId?: string;
}

export interface WorkflowOption {
  workflowId: string;
  name: string;
  description: string;
  risk?: string;
  recommended?: boolean;
  ruledOutReason?: string;
  parameters?: Record<string, string>;
}

export interface ApprovalRequest {
  name: string;
  namespace?: string;
  remediationRequestName?: string;
  confidence: number;
  confidenceLevel: string;
  reason: string;
  whyApprovalRequired?: string;
  recommendedWorkflow?: { workflowId: string; version: string; rationale: string };
  investigationSummary?: string;
  evidenceCollected?: string[];
  recommendedActions?: Array<{ action: string; rationale: string }>;
  alternativesConsidered?: Array<{ approach: string; prosCons: string }>;
  policyEvaluation?: { policyName: string; matchedRules: string[]; decision: string };
  requiredBy: string;
  /** Binds the decision to the reviewed RAR instance and content
   * (kubernaut#2760 / DD-AF-018): kubernaut_approve requires the
   * review_token returned by kubernaut_get_approval_request. */
  reviewToken?: string;
}

export interface ApprovalResolution {
  name: string;
  decision: "Approved" | "Rejected" | "Expired";
  decidedBy?: string;
  decidedAt?: string;
  decisionMessage?: string;
  workflowOverride?: { workflowName: string; parameters?: Record<string, string>; rationale?: string };
}

// kubernaut-console#90 (F-12): approval_request/approval_request_resolved
// are operator-decision-critical -- a JSON-syntax-valid but wrong-shape
// payload must not silently render a garbled approval card or resolution.
// These check only the fields the UI actually depends on being present and
// correctly typed (see ApprovalCard.tsx); other optional fields are left
// unchecked, matching the interfaces above.
export function isApprovalRequest(data: unknown): data is ApprovalRequest {
  if (!isRecord(data)) return false;
  return (
    typeof data.name === "string" &&
    typeof data.confidence === "number" &&
    typeof data.confidenceLevel === "string" &&
    typeof data.reason === "string" &&
    typeof data.requiredBy === "string"
  );
}

export function isApprovalResolution(data: unknown): data is ApprovalResolution {
  if (!isRecord(data)) return false;
  return (
    typeof data.name === "string" &&
    (data.decision === "Approved" || data.decision === "Rejected" || data.decision === "Expired")
  );
}

export interface AlignmentFinding {
  step_index: number;
  step_kind: string;
  tool: string;
  explanation: string;
}

export interface AlignmentVerdict {
  result: string;
  circuit_breaker_activated: boolean;
  summary: string;
  flagged: number;
  total: number;
  findings: AlignmentFinding[];
  grounding_review?: {
    grounded: boolean;
    explanation: string;
  } | null;
}

export function isAlignmentVerdict(data: unknown): data is AlignmentVerdict {
  if (!isRecord(data)) return false;
  return (
    typeof data.result === "string" &&
    typeof data.summary === "string" &&
    Array.isArray(data.findings)
  );
}

export type VerificationStepName = "stabilization_elapsed" | "spec_hash_computed" | "alert_check" | "health_check";
export type VerificationStepStatus = "in_progress" | "completed" | "failed";

export interface VerificationStep {
  step: VerificationStepName;
  status: VerificationStepStatus;
  detail?: string;
  elapsedSeconds?: number;
  retryCount?: number;
  updatedAt: number;
}

export interface TargetDivergence {
  discoveryTarget: { apiVersion: string; kind: string; name: string; namespace?: string };
  signalTarget: { apiVersion: string; kind: string; name: string; namespace?: string };
}

export interface ChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  timestamp: number;
  thinking?: ThinkingEntry[];
  workflowOptions?: WorkflowOption[];
  rca?: RCAData;
  stabilizationWindow?: number;
  verifyingStartedAt?: number;
  verificationSteps?: VerificationStep[];
  isStreaming?: boolean;
  phase?: "investigation" | "decision" | "remediation" | "verifying" | "failed" | "timed_out" | "complete";
  thinkingLabel?: string;
  approvalRequest?: ApprovalRequest;
  approvalResolution?: ApprovalResolution;
  rrId?: string;
  alertName?: string;
  namespace?: string;
  resource?: string;
  clusterId?: string;
  recoverySignal?: "problem_resolved" | "alignment_check_failed";
  alignmentVerdict?: AlignmentVerdict;
  targetDivergence?: TargetDivergence;
}

export type ConnectionStatus = "idle" | "connected" | "reconnecting" | "lost" | "interrupted";

function loadMessages(storage?: ChatStorage): ChatMessage[] {
  try {
    const raw = (storage ?? sessionStorage).getItem(CONSOLE_MESSAGES_KEY);
    if (!raw) return [];
    // sessionStorage is browser-tamperable: validate the parsed shape
    // before rendering persisted history (React escapes text, but a
    // tampered structure must not reach chat state at all).
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (m): m is ChatMessage =>
        typeof m === "object" && m !== null && typeof (m as ChatMessage).id === "string",
    );
  } catch {
    return [];
  }
}

function saveMessages(messages: ChatMessage[], storage?: ChatStorage) {
  try {
    const toSave = messages.map((m) => ({
      ...m,
      isStreaming: false,
      thinking: m.thinking?.slice(-20),
    }));
    (storage ?? sessionStorage).setItem(CONSOLE_MESSAGES_KEY, JSON.stringify(toSave));
  } catch {
    try {
      const trimmed = messages.slice(-10).map((m) => ({
        ...m,
        isStreaming: false,
        thinking: undefined,
      }));
      (storage ?? sessionStorage).setItem(CONSOLE_MESSAGES_KEY, JSON.stringify(trimmed));
    } catch {
      // Storage completely unavailable
    }
  }
}

function loadContextId(storage?: ChatStorage): string | undefined {
  return (storage ?? sessionStorage).getItem(CONSOLE_CONTEXT_KEY) || undefined;
}

function saveContextId(id: string, storage?: ChatStorage) {
  try {
    (storage ?? sessionStorage).setItem(CONSOLE_CONTEXT_KEY, id);
  } catch {
    // Storage unavailable
  }
}

function loadPendingContext(storage?: ChatStorage): string[] {
  try {
    const raw = (storage ?? sessionStorage).getItem(CONSOLE_PENDING_CONTEXT_KEY);
    if (!raw) return [];
    // sessionStorage is browser-tamperable: pending-context entries flow
    // into request payloads, so validate the string-array shape.
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function savePendingContext(entries: string[], storage?: ChatStorage) {
  try {
    if (entries.length === 0) {
      (storage ?? sessionStorage).removeItem(CONSOLE_PENDING_CONTEXT_KEY);
    } else {
      (storage ?? sessionStorage).setItem(CONSOLE_PENDING_CONTEXT_KEY, JSON.stringify(entries));
    }
  } catch {
    // Storage unavailable
  }
}

function friendlyError(raw: string): string {
  if (/fetch|network|ERR_CONNECTION/i.test(raw)) return "Unable to reach the server. Check your connection and try again.";
  if (/HTTP 5\d\d/i.test(raw)) return "The server encountered an error. Please try again in a moment.";
  if (/HTTP 401|HTTP 403|unauthorized/i.test(raw)) return "Your session has expired. Please sign in again.";
  if (/HTTP 429/i.test(raw)) return "Too many requests. Please wait a moment before trying again.";
  if (/timeout|aborted/i.test(raw)) return "The request timed out. Please try again.";
  if (/maximum retries/i.test(raw)) return "Connection lost after multiple retries. Please check your network.";
  return raw;
}

// kubernaut#2096 follow-up (2026-08-11): a stream dropped after the server
// had already started this investigation must not be silently retried with
// an identical request -- see StreamOptions.onStreamInterrupted's doc
// comment for why. Tell the user plainly instead: the RR/investigation may
// still be running server-side even though this chat stream died, and
// resending would risk starting a duplicate.
const STREAM_INTERRUPTED_MESSAGE =
  "Connection to the investigation was lost. It may still be running in the background -- " +
  "check its status above before resending, since resending now could start a duplicate investigation.";

function parseDuration(value: string | number): number {
  if (typeof value === "number") return value;
  const match = value.match(/^(\d+)(s|m|h)?$/);
  if (!match) return 0;
  const num = parseInt(match[1], 10);
  const unit = match[2] || "s";
  if (unit === "m") return num * 60;
  if (unit === "h") return num * 3600;
  return num;
}

export const FRESH_CONTEXT_ERROR = "Unable to create a fresh conversation context. Try New conversation again.";

export function useChat() {
  return useChatWithSession();
}

/**
 * Internal seam: callers of the public no-argument hook keep legacy behavior.
 * `history` wires the #167 browser-owned scoped store: hydration happens at
 * the state initializers (no post-mount flash), the guarded persist effect
 * runs on message/phase change, `clearHistory` deletes the snapshot, and
 * rrIds observed on the live stream are recorded for D10 provenance
 * (restored rrIds never drive status/approval/reset effects).
 */
export interface ChatHistoryIntegration {
  store: ChatHistoryStore;
  restored: RestoredChatHistory | null;
  /** Supplies the owner layer's current draft at save time. */
  getDraft(): string;
}

export function useChatWithSession(session?: PageChatSession, history?: ChatHistoryIntegration) {
  const authCtx = useContext(AuthContext);
  const configCtx = useContext(ConfigContext);
  if (session !== undefined && (!session || !session.storage ||
    typeof session.storage.getItem !== "function" || typeof session.storage.setItem !== "function" ||
    typeof session.storage.removeItem !== "function" || typeof session.rotateContext !== "function" ||
    typeof session.clearConversation !== "function")) {
    throw new Error("Invalid page chat session");
  }
  if (history !== undefined && (!history || !history.store || typeof history.getDraft !== "function")) {
    throw new Error("Invalid chat history integration");
  }
  const storage = session?.storage;
  const restored = history?.restored ?? null;

  const [messages, setMessages] = useState<ChatMessage[]>(() => restored?.messages ?? loadMessages(storage));
  const [isStreaming, setIsStreaming] = useState(false);
  const initialContext = loadContextId(storage);
  const contextIdRef = useRef<string | undefined>(initialContext);
  const [error, setError] = useState<string | null>(() => session && !initialContext ? FRESH_CONTEXT_ERROR : null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");

  const abortRef = useRef<AbortController | null>(null);
  const activeAgentMsgIdRef = useRef<string | null>(null);
  const activeRrIdRef = useRef<string | undefined>(undefined);
  const thinkingRef = useRef<ThinkingEntry[]>([]);
  const observedToolCallsRef = useRef(0);
  const artifactRef = useRef("");
  // #167: new message ids must never collide with restored ones — the
  // per-page counter starts past the highest restored numeric suffix.
  // Suffixes at or near Number.MAX_SAFE_INTEGER saturate the counter (++
  // stops changing the value), so in that case new ids switch to a
  // collision-free random namespace instead (CodeRabbit round 3 follow-up).
  const messageIdRef = useRef((() => {
    let highest = 0;
    for (const message of restored?.messages ?? []) {
      const match = /^msg-(\d+)$/.exec(message.id);
      if (!match) continue;
      const suffix = Number(match[1]);
      if (Number.isSafeInteger(suffix)) highest = Math.max(highest, suffix);
    }
    return highest;
  })());
  const idNamespaceSaturatedRef = useRef((() => {
    for (const message of restored?.messages ?? []) {
      const match = /^msg-(\d+)$/.exec(message.id);
      if (match && Number(match[1]) >= Number.MAX_SAFE_INTEGER - 1) return true;
    }
    return false;
  })());
  const lastSendRef = useRef(0);
  const terminalReceivedRef = useRef(false);
  const pendingContextRef = useRef<string[]>(loadPendingContext(storage));
  const conversationGenerationRef = useRef(0);
  const getConversationGeneration = useCallback(() => conversationGenerationRef.current, []);
  const isConversationCurrent = useCallback(
    (generation: number) => conversationGenerationRef.current === generation,
    [],
  );
  const [investigationStartTime, setInvestigationStartTime] = useState<number | undefined>(undefined);
  const [currentPhase, setCurrentPhase] = useState<ChatMessage["phase"]>(() => restored?.phase ?? loadPersistedPhase(storage));

  // D10: rrIds observed on the live stream after restore. Restored rrIds
  // start absent; only live events (or a new send's events) make an rrId
  // eligible to drive useRRStatus, the approval fetch and the
  // session-reset effect. The version counter makes set changes reactive so
  // consumers re-evaluate when a restored rrId becomes live-observed.
  const liveRrIdsRef = useRef<Set<string>>(new Set());
  const [liveRrIdVersion, setLiveRrIdVersion] = useState(0);
  const recordLiveRrId = useCallback((id: string | undefined) => {
    if (id && !liveRrIdsRef.current.has(id)) {
      liveRrIdsRef.current.add(id);
      setLiveRrIdVersion((version) => version + 1);
    }
  }, []);
  const isLiveRrId = useCallback((id: string | undefined): id is string => Boolean(id) && liveRrIdsRef.current.has(id!), []);

  useEffect(() => {
    if (!isStreaming) {
      saveMessages(messages, storage);
      // #167 (SC-28 minimization): an empty conversation with no draft is
      // not persisted — nothing to restore.
      if (history && contextIdRef.current && (messages.length > 0 || history.getDraft() !== "")) {
        history.store.save({ conversationId: contextIdRef.current, messages, draft: history.getDraft(), phase: currentPhase });
      }
    }
  }, [messages, isStreaming, storage, history, currentPhase]);

  useEffect(() => {
    savePersistedPhase(currentPhase, storage);
  }, [currentPhase, storage]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const resetContext = useCallback(() => {
    if (session) {
      contextIdRef.current = session.rotateContext();
      if (!contextIdRef.current) setError(FRESH_CONTEXT_ERROR);
      return;
    }
    const freshId = crypto.randomUUID();
    contextIdRef.current = freshId;
    saveContextId(freshId);
  }, [session]);

  const addPendingContext = useCallback((text: string) => {
    pendingContextRef.current = [...pendingContextRef.current, text];
    savePendingContext(pendingContextRef.current, storage);
  }, [storage]);

  const canSendMessage = useCallback(() => !session || Boolean(contextIdRef.current), [session]);

  const nextId = () => (idNamespaceSaturatedRef.current ? `msg-${crypto.randomUUID()}` : `msg-${++messageIdRef.current}`);

  const sendMessage = useCallback(async (text: string, options?: { silent?: boolean }) => {
    if (!(authCtx?.lifecycle?.isCurrent() ?? true)) return;
    if (!canSendMessage()) {
      setError(FRESH_CONTEXT_ERROR);
      return;
    }
    const conversationGeneration = conversationGenerationRef.current;
    const isCurrentConversation = () => isConversationCurrent(conversationGeneration);
    const now = Date.now();
    if (now - lastSendRef.current < 500) return;
    lastSendRef.current = now;

    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    setError(null);

    if (!options?.silent) {
      const userMsg: ChatMessage = {
        id: nextId(),
        role: "user",
        text,
        timestamp: now,
      };
      setMessages((prev) => [...prev, userMsg]);
    }

    const agentMsgId = nextId();
    activeAgentMsgIdRef.current = agentMsgId;
    thinkingRef.current = [];
    observedToolCallsRef.current = 0;
    artifactRef.current = "";
    terminalReceivedRef.current = false;

    const agentMsg: ChatMessage = {
      id: agentMsgId,
      role: "agent",
      text: "",
      timestamp: Date.now(),
      thinking: [],
      isStreaming: true,
    };
    setMessages((prev) => [...prev, agentMsg]);
    setIsStreaming(true);

    let effectiveText = text;
    if (pendingContextRef.current.length > 0 && !options?.silent) {
      const ctx = pendingContextRef.current.join('\n');
      effectiveText = `${ctx}\n\n${text}`;
      pendingContextRef.current = [];
      savePendingContext([], storage);
    }

    const request = buildStreamRequest(effectiveText, contextIdRef.current);
    const controller = new AbortController();
    abortRef.current = controller;

    const updateAgent = (updates: Partial<ChatMessage>) => {
      if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
      setMessages((prev) =>
        prev.map((m) => (m.id === agentMsgId ? { ...m, ...updates } : m))
      );
    };

    const DISCOVERY_PHASE_PATTERN = /discover.*workflow|remediation option|available workflow|searching.*workflow/i;

    const handleEvent = (event: A2AEvent) => {
      if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
      if (!session && !contextIdRef.current && event.contextId) {
        contextIdRef.current = event.contextId;
        saveContextId(event.contextId, storage);
      }

      if (event.kind === "artifact-update") {
        const dataPart = event.artifact.parts.find(
          (p): p is DataPart => p.kind === "data"
        );

        const isDecision = event.artifact.metadata?.schema === "investigation_summary" ||
          event.artifact.metadata?.type === "decision" ||
          event.artifact.metadata?.type === "investigation_summary";

        if (dataPart && isDecision) {
          const textFallback = event.artifact.parts
            .filter((p) => p.kind === "text")
            .map((p) => (p as { text: string }).text)
            .join("");

          // kubernaut-console#90 (F-12): the previous `as unknown as
          // InvestigationSummary` type assertion performed zero runtime
          // validation -- a wrong-shape (but JSON-valid) payload would
          // silently propagate `undefined` fields into RCAData/ChatMessage.
          // isInvestigationSummary() already existed as a unit-tested
          // validator but was never called from production code; it now
          // gates this block for real.
          const rawData = dataPart.data;
          if (!isInvestigationSummary(rawData)) {
            console.error("[a2a] investigation_summary artifact failed shape validation; discarding structured fields", rawData);
            setError("Received a malformed investigation summary from the server. Some details may be missing.");
            setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");
            updateAgent({
              phase: "decision",
              text: textFallback,
              thinking: [...thinkingRef.current],
              thinkingLabel: undefined,
            });
            artifactRef.current = "";
            terminalReceivedRef.current = true;
            return;
          }

          const payload: InvestigationSummary = rawData;

          const updates: Partial<ChatMessage> = { phase: "decision", thinking: [...thinkingRef.current], thinkingLabel: undefined };
          setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");

          const metaRrId = event.artifact.metadata?.rr_id as string | undefined;
          if (metaRrId) {
            updates.rrId = metaRrId;
            recordLiveRrId(metaRrId);
          }

          if (payload.rca) {
            const parsedNamespace = parseRcaNamespace(
              payload.rca.target || "",
              payload.namespace,
              payload.rca.namespace,
            );

            const tokenMetricsPresent = payload.rca.prompt_tokens !== undefined
              || payload.rca.completion_tokens !== undefined
              || payload.rca.total_tokens !== undefined;
            const tokenMetricsAvailable = payload.rca.prompt_tokens !== undefined
              && payload.rca.completion_tokens !== undefined
              && payload.rca.total_tokens !== undefined;
            const metricsPending = event.artifact.metadata?.schema === "early_rca"
              || payload.rca.tool_calls_count === undefined
              || payload.rca.llm_turns === undefined
              || (tokenMetricsPresent && payload.options === undefined)
              // Older early-RCA payloads serialized unavailable counters as
              // zero instead of omitting them.
              || (payload.rca.tool_calls_count === 0 && payload.rca.llm_turns === 0
                && (payload.options === undefined || observedToolCallsRef.current > 0));

            updates.rca = {
              severity: payload.rca.severity,
              confidence: payload.rca.confidence,
              causalChain: payload.rca.causal_chain ?? [],
              target: payload.rca.target,
              toolCallsCount: payload.rca.tool_calls_count ?? 0,
              llmTurns: payload.rca.llm_turns ?? 0,
              promptTokens: payload.rca.prompt_tokens ?? 0,
              completionTokens: payload.rca.completion_tokens ?? 0,
              totalTokens: payload.rca.total_tokens ?? 0,
              tokenMetricsAvailable,
              metricsPending,
              summary: payload.summary || textFallback,
              rrId: payload.rr_id,
              signalName: payload.signal_name,
              namespace: parsedNamespace,
              clusterId: payload.cluster_id,
            };
            recordLiveRrId(payload.rr_id);
          }

          if (payload.rr_id) {
            updates.rrId = payload.rr_id;
            recordLiveRrId(payload.rr_id);
          }
          if (payload.signal_name) {
            updates.alertName = payload.signal_name;
          }
          if (payload.namespace || payload.rca?.namespace) {
            updates.namespace = payload.namespace || payload.rca?.namespace;
          }
          if (payload.rca?.target) {
            updates.resource = payload.rca.target;
          }
          if (payload.cluster_id) {
            updates.clusterId = payload.cluster_id;
          }

          if (Array.isArray(payload.options)) {
            updates.workflowOptions = payload.options.map((o) => ({
              workflowId: o.workflow_id,
              name: o.name,
              description: o.description,
              risk: o.risk,
              recommended: o.recommended ?? false,
              ruledOutReason: o.ruled_out_reason,
              parameters: o.parameters,
            }));
          }

          if (payload.searched_target && payload.signal_target) {
            const dt = payload.searched_target;
            const st = payload.signal_target;
            const targetsMatch = dt.kind === st.kind && dt.name === st.name && dt.api_version === st.api_version;
            if (!targetsMatch) {
              updates.targetDivergence = {
                discoveryTarget: { apiVersion: dt.api_version, kind: dt.kind, name: dt.name, namespace: dt.namespace },
                signalTarget: { apiVersion: st.api_version, kind: st.kind, name: st.name, namespace: st.namespace },
              };
            }
          }

          updates.text = "";
          artifactRef.current = "";
          terminalReceivedRef.current = true;
          updateAgent(updates);
        } else if (dataPart && event.artifact.metadata?.type === "execution_progress") {
          const payload = dataPart.data as {
            current_phase: string;
            rr_name?: string;
            started_at?: string;
            completed_at?: string;
            cluster_id?: string;
          };

          const artifactPhase = payload.current_phase;
          const isTerminal = artifactPhase === "Completed" || artifactPhase === "Failed";
          if (isTerminal) {
            terminalReceivedRef.current = true;
          }

          const mappedPhase: ChatMessage["phase"] = artifactPhase === "Failed" ? "failed"
               : isTerminal ? "complete"
               : artifactPhase === "Verifying" ? "verifying"
               : "remediation";

          const updates: Partial<ChatMessage> = { phase: mappedPhase };
          setCurrentPhase((prev) => maxChatPhase(prev, mappedPhase) ?? mappedPhase);

          if (payload.rr_name) {
            updates.rrId = payload.rr_name;
            recordLiveRrId(payload.rr_name);
          }
          if (payload.cluster_id) {
            updates.clusterId = payload.cluster_id;
          }

          const swRaw = event.artifact.metadata?.stabilization_window;
          if (swRaw) {
            const sw = parseDuration(swRaw as string | number);
            if (sw > 0) updates.stabilizationWindow = sw;
          }

          if (payload.started_at && artifactPhase === "Verifying") {
            const ts = new Date(payload.started_at).getTime();
            if (!Number.isNaN(ts)) updates.verifyingStartedAt = ts;
          }

          updateAgent(updates);
        } else {
          const text = event.artifact.parts
            .filter((p) => p.kind === "text")
            .map((p) => (p as { text: string }).text)
            .join("");
          if (event.append === false) {
            artifactRef.current = text;
          } else {
            artifactRef.current += text;
          }
          updateAgent({ text: artifactRef.current });
        }
      }

      if (event.kind === "status-update") {
        if (event.metadata) console.debug("[useChat] status-update metadata:", JSON.stringify(event.metadata));
        handleStatusEvent(event, updateAgent);
      }
    };

    const handleStatusEvent = (
      event: StatusUpdateEvent,
      update: (u: Partial<ChatMessage>) => void
    ) => {
      const metaType = event.metadata?.type;

      if (event.metadata?.rr_id && typeof event.metadata.rr_id === "string") {
        const incomingRrId = event.metadata.rr_id;
        if (activeRrIdRef.current && activeRrIdRef.current !== incomingRrId) {
          setCurrentPhase(undefined);
          setInvestigationStartTime(undefined);
        }
        activeRrIdRef.current = incomingRrId;
        recordLiveRrId(incomingRrId);
        setInvestigationStartTime((prev) => prev ?? Date.now());
        const rrUpdate: Partial<ChatMessage> = { rrId: event.metadata.rr_id };
        if (event.metadata.alert_name) rrUpdate.alertName = event.metadata.alert_name as string;
        if (event.metadata.namespace) rrUpdate.namespace = event.metadata.namespace as string;
        if (event.metadata.cluster_id) rrUpdate.clusterId = event.metadata.cluster_id as string;
        if (event.metadata.target) {
          rrUpdate.resource = formatResourceDisplay(
            event.metadata.kind as string | undefined,
            event.metadata.target as string,
          );
        }
        if (event.metadata.phase) {
          const phaseMap: Record<string, ChatMessage["phase"]> = {
            Pending: "investigation",
            Processing: "investigation",
            Analyzing: "investigation",
            Investigating: "investigation",
            AwaitingApproval: "decision",
            Executing: "remediation",
            Verifying: "verifying",
            Blocked: "failed",
            Completed: "complete",
            Failed: "failed",
            TimedOut: "timed_out",
            Skipped: "complete",
            Cancelled: "complete",
          };
          rrUpdate.phase = phaseMap[event.metadata.phase as string] ?? "investigation";
          setCurrentPhase((prev) => maxChatPhase(prev, rrUpdate.phase) ?? rrUpdate.phase);

          if (event.metadata.phase === "Verifying" || event.metadata.phase === "Executing") {
            const swRaw = event.metadata.stabilization_window;
            if (swRaw) {
              const sw = parseDuration(swRaw as string | number);
              if (sw > 0) rrUpdate.stabilizationWindow = sw;
            }
            if (event.metadata.started_at) {
              const ts = new Date(event.metadata.started_at as string).getTime();
              if (!Number.isNaN(ts)) rrUpdate.verifyingStartedAt = ts;
            }
          }
        }
        update(rrUpdate);
      }

      if (metaType === "keepalive") return;

      if (metaType === "approval_request") {
        try {
          const msgText = (event.status.message?.parts ?? [])
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("") || "";
          const parsed = JSON.parse(msgText);
          // kubernaut-console#90 (F-12): approval_request is
          // operator-decision-critical -- a JSON-syntax-valid but
          // wrong-shape payload must surface visibly, not render a
          // garbled/partial approval card.
          if (!isApprovalRequest(parsed)) {
            console.error("[a2a] approval_request payload failed shape validation", parsed);
            setError("Received a malformed approval request from the server. Please check the RemediationRequest directly before approving.");
            return;
          }
          // kubernaut#2760: the artifact may carry the reviewed-content
          // binding; map it onto the card so a later decision can forward it.
          update({
            approvalRequest: {
              ...parsed,
              reviewToken: (parsed as { review_token?: string }).review_token ?? parsed.reviewToken,
            },
          });
        } catch {
          // Non-JSON approval_request payload
        }
        return;
      }

      if (metaType === "approval_request_resolved") {
        try {
          const msgText = (event.status.message?.parts ?? [])
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("") || "";
          const parsed = JSON.parse(msgText);
          if (!isApprovalResolution(parsed)) {
            console.error("[a2a] approval_request_resolved payload failed shape validation", parsed);
            setError("Received a malformed approval resolution from the server.");
            return;
          }
          update({ approvalResolution: parsed });
        } catch {
          // Non-JSON approval_request_resolved payload
        }
        return;
      }

      if (metaType === "problem_resolved") {
        update({ recoverySignal: "problem_resolved" });
        return;
      }

      if (metaType === "verification_step") {
        const step = event.metadata?.step as VerificationStepName | undefined;
        const stepStatus = event.metadata?.step_status as VerificationStepStatus | undefined;
        if (!step || !stepStatus) return;

        const newStep: VerificationStep = {
          step,
          status: stepStatus,
          detail: event.metadata?.detail as string | undefined,
          elapsedSeconds: typeof event.metadata?.elapsed_s === "number" ? event.metadata.elapsed_s : undefined,
          retryCount: typeof event.metadata?.retry_count === "number" ? event.metadata.retry_count : undefined,
          updatedAt: Date.now(),
        };

        setMessages((prev) => {
          let lastAgentIdx = prev.length - 1;
          while (lastAgentIdx >= 0 && prev[lastAgentIdx].role !== "agent") lastAgentIdx--;
          if (lastAgentIdx === -1) return prev;
          const msg = prev[lastAgentIdx];
          const existing = msg.verificationSteps ?? [];
          const stepIdx = existing.findIndex((s) => s.step === step);
          const updated = [...existing];
          if (stepIdx >= 0) {
            updated[stepIdx] = newStep;
          } else {
            updated.push(newStep);
          }
          const copy = [...prev];
          copy[lastAgentIdx] = { ...msg, verificationSteps: updated };
          return copy;
        });
        return;
      }

      if (metaType === "alignment_check_failed") {
        try {
          const msgText = (event.status.message?.parts ?? [])
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("") || "";
          const verdict = JSON.parse(msgText);
          // kubernaut-console#90 (F-12): treat a JSON-valid-but-wrong-shape
          // verdict identically to a JSON-syntax error -- degrade to
          // "recoverySignal without verdict" rather than propagating a
          // garbled AlignmentVerdict.
          if (!isAlignmentVerdict(verdict)) {
            console.error("[a2a] alignment_check_failed payload failed shape validation", verdict);
            update({ recoverySignal: "alignment_check_failed" });
            return;
          }
          update({ recoverySignal: "alignment_check_failed", alignmentVerdict: verdict });
        } catch {
          update({ recoverySignal: "alignment_check_failed" });
        }
        return;
      }

      if (metaType === "decision") {
        try {
          const msgText = (event.status.message?.parts ?? [])
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("") || "";
          if (msgText.length >= 512 && msgText.endsWith("...")) {
            console.warn("[a2a] Decision payload truncated by backend (>512 chars). See kubernaut#1395.");
            return;
          }
          const parsed = JSON.parse(msgText);
          const updates: Partial<ChatMessage> = { phase: "decision", text: "", thinkingLabel: undefined };
          setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");
          updates.thinking = [...thinkingRef.current];

          // cluster_id is only ever present on the envelope metadata for this
          // event type, never in the parsed JSON text body — see TP-CONSOLE-35.
          if (event.metadata?.cluster_id) {
            updates.clusterId = event.metadata.cluster_id as string;
          }

          if (parsed.rca) {
            const parsedNamespace = parseRcaNamespace(
              parsed.rca.target || "",
              parsed.namespace,
              parsed.rca.namespace,
            );
            const tokenMetricsPresent = parsed.rca.prompt_tokens !== undefined
              || parsed.rca.completion_tokens !== undefined
              || parsed.rca.total_tokens !== undefined;
            const tokenMetricsAvailable = parsed.rca.prompt_tokens !== undefined
              && parsed.rca.completion_tokens !== undefined
              && parsed.rca.total_tokens !== undefined;
            const metricsPending = event.metadata?.schema === "early_rca"
              || parsed.rca.tool_calls_count === undefined
              || parsed.rca.llm_turns === undefined
              || (tokenMetricsPresent && parsed.options === undefined)
              || (parsed.rca.tool_calls_count === 0 && parsed.rca.llm_turns === 0
                && (parsed.options === undefined || observedToolCallsRef.current > 0));

            updates.rca = {
              severity: parsed.rca.severity,
              confidence: parsed.rca.confidence,
              causalChain: parsed.rca.causal_chain ?? [],
              target: parsed.rca.target,
              toolCallsCount: parsed.rca.tool_calls_count ?? 0,
              llmTurns: parsed.rca.llm_turns ?? 0,
              promptTokens: parsed.rca.prompt_tokens ?? 0,
              completionTokens: parsed.rca.completion_tokens ?? 0,
              totalTokens: parsed.rca.total_tokens ?? 0,
              tokenMetricsAvailable,
              metricsPending,
              summary: parsed.summary ?? "",
              signalName: parsed.signal_name,
              namespace: parsedNamespace,
              rrId: parsed.rr_id,
            };
            recordLiveRrId(parsed.rr_id);
            if (parsed.rr_id) {
              updates.rrId = parsed.rr_id;
              recordLiveRrId(parsed.rr_id);
            }
            if (parsed.signal_name) {
              updates.alertName = parsed.signal_name;
            }
            if (parsedNamespace) {
              updates.namespace = parsedNamespace;
            }
            if (parsed.rca.target) {
              updates.resource = parsed.rca.target;
            }
          }

          if (Array.isArray(parsed.options)) {
            updates.workflowOptions = parsed.options.map((o: Record<string, unknown>) => ({
              workflowId: o.workflow_id || o.workflowId,
              name: o.name,
              description: o.description,
              risk: o.risk,
              recommended: o.recommended ?? false,
              ruledOutReason: o.ruled_out_reason as string | undefined,
              parameters: o.parameters as Record<string, string> | undefined,
            }));
          }

          artifactRef.current = "";
          terminalReceivedRef.current = true;
          update(updates);
        } catch {
          // Not structured JSON
        }
        return;
      }

      if (metaType === "output") {
        try {
          const msgText = (event.status.message?.parts ?? [])
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("") || "";
          if (msgText.length >= 512 && msgText.endsWith("...")) {
            console.warn("[a2a] Output payload truncated by backend (>512 chars). See kubernaut#1395.");
            return;
          }
          const parsed = JSON.parse(msgText);
          if (Array.isArray(parsed.steps)) {
            const updates: Partial<ChatMessage> = {
              phase: parsed.completed ? "complete" : "remediation",
            };
            const swRaw = event.metadata?.stabilization_window ?? parsed.stabilization_window;
            if (swRaw) {
              const swSeconds = parseDuration(swRaw);
              if (swSeconds > 0) updates.stabilizationWindow = swSeconds;
            }
            update(updates);
          }
        } catch {
          // Not structured execution JSON
        }
        return;
      }

        if (
        metaType === "reasoning" ||
        metaType === "reasoning_content" ||
        metaType === "status" ||
        metaType === "investigation" ||
        metaType === "preflight" ||
        metaType === "tool_call"
        ) {
          if (metaType === "tool_call") {
            observedToolCallsRef.current += 1;
          }

        // kubernaut-console#32 / upstream kubernaut#1716: a provider-redacted
        // reasoning turn always carries empty text — it must still surface as
        // its own distinct entry (never silently dropped, never merged into
        // a preceding entry) so the operator sees that reasoning occurred.
        if (metaType === "reasoning_content" && event.metadata?.redacted === true) {
          thinkingRef.current = [
            ...thinkingRef.current,
            { id: `t-${Date.now()}`, type: "reasoning_content", text: "", redacted: true },
          ];
          update({ thinking: [...thinkingRef.current] });
          return;
        }

        const text = (event.status.message?.parts ?? [])
          .filter((p) => p.kind === "text")
          .map((p) => p.text)
          .join("") || "";

        const phaseMatch = text.match(/(?:Progress|Remediation phase):\s*(Analyzing|Executing|Verifying|Completed|Failed)/i);
        if (phaseMatch) {
          const currentPhase = phaseMatch[1].toLowerCase();
          const isTerminal = currentPhase === "completed" || currentPhase === "failed";
          if (isTerminal) {
            terminalReceivedRef.current = true;
          }

          let messagePhase: ChatMessage["phase"];
          if (currentPhase === "failed") messagePhase = "failed";
          else if (isTerminal) messagePhase = "complete";
          else if (currentPhase === "verifying") messagePhase = "verifying";
          else messagePhase = "remediation";

          update({ phase: messagePhase });
          return;
        }

        if (text.trim()) {
          const thinkingUpdates: Partial<ChatMessage> = { thinking: undefined };

          if (DISCOVERY_PHASE_PATTERN.test(text)) {
            thinkingUpdates.thinkingLabel = "Discovering workflows";
          }

          const last = thinkingRef.current[thinkingRef.current.length - 1];
          if (last && last.type === metaType) {
            const prevEndsWithSpace = /\s$/.test(last.text);
            const newStartsWithSpace = /^\s/.test(text);
            const prevEndsWithBreak = /[.!?:]\s*$/.test(last.text);
            const newStartsSentence = /^(?:[A-Z*#\-\d])/.test(text);
            let separator = "";
            if (prevEndsWithBreak && newStartsSentence) {
              separator = "\n\n";
            } else if (!prevEndsWithSpace && !newStartsWithSpace) {
              separator = "";
            }
            last.text += separator + text;
            thinkingRef.current = [...thinkingRef.current.slice(0, -1), { ...last }];
          } else {
            thinkingRef.current = [
              ...thinkingRef.current,
              { id: `t-${Date.now()}`, type: metaType, text: text.trimStart() },
            ];
          }
          thinkingUpdates.thinking = [...thinkingRef.current];
          update(thinkingUpdates);
        }
        return;
      }

      if (event.final || event.status.state === "completed" || event.status.state === "input-required") {
        terminalReceivedRef.current = true;
        update({ isStreaming: false });
      }
    };

    setConnectionStatus("connected");

    if (USE_MOCK) {
      await mockStreamA2A(text, handleEvent, controller.signal);
      if (!isCurrentConversation()) return;
      updateAgent({ isStreaming: false });
      setIsStreaming(false);
      setConnectionStatus("idle");
      return;
    }

    let token: string | undefined;
    try {
      token = authCtx?.provider ? await authCtx.provider.getToken() : undefined;
    } catch { /* proceed without token */ }
    if (!isCurrentConversation()) return;

    await streamA2A(request, {
      baseUrl: configCtx?.backendUrl,
      fetchFn: configCtx?.fetchFn,
      token,
      onEvent: handleEvent,
      onAuthenticationRequired: authCtx?.lifecycle
        ? () => {
            if (isCurrentConversation()) authCtx.lifecycle?.invalidate("authentication-required");
          }
        : undefined,
      onError: (err) => {
        if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
        setError(friendlyError(err.message));
        updateAgent({ isStreaming: false });
        setIsStreaming(false);
        setConnectionStatus("idle");
      },
      onComplete: () => {
        if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
        updateAgent({ isStreaming: false });
        setIsStreaming(false);
        setConnectionStatus("idle");
      },
      onConnectionLost: () => {
        if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
        if (terminalReceivedRef.current) return;
        setConnectionStatus("lost");
      },
      onReconnecting: () => {
        if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
        if (terminalReceivedRef.current) return;
        setConnectionStatus("reconnecting");
      },
      onStreamInterrupted: () => {
        if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
        setConnectionStatus("interrupted");
        setError(STREAM_INTERRUPTED_MESSAGE);
        updateAgent({ isStreaming: false });
        setIsStreaming(false);
      },
      isCurrent: () => (authCtx?.lifecycle?.isCurrent() ?? true) && isCurrentConversation(),
      requireBackendIncarnation: configCtx?.requireBackendIncarnation,
      onBackendIncarnation: (incarnation) => {
        if (isCurrentConversation()) authCtx?.lifecycle?.observeBackendIncarnation?.(incarnation);
      },
      signal: controller.signal,
    });
  }, [authCtx, configCtx, session, storage, history, canSendMessage, isConversationCurrent, recordLiveRrId]);

  const cancelStream = useCallback(() => {
    abortRef.current?.abort();
    if (activeAgentMsgIdRef.current) {
      const id = activeAgentMsgIdRef.current;
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, isStreaming: false } : m))
      );
      activeAgentMsgIdRef.current = null;
    }
    setIsStreaming(false);
    setConnectionStatus("idle");
  }, []);

  // "New conversation" must guarantee a genuinely new backend session, not
  // just a visually-empty local one. Leaving contextIdRef merely undefined
  // (the old behavior) sends the next message with an empty contextId, which
  // AF's SessionInterceptor (BR-SESS-020) silently reattaches to whatever
  // session is still "active" for this user identity (rolling ~10min idle
  // window / 2h max TTL) -- so a user could click "New conversation" and
  // unknowingly resume an old investigation's backend context. resetContext()
  // clearConsoleSessionState() also rotates the context ID, so an explicit
  // reset cannot be silently reattached to the prior user session.
  const clearHistory = useCallback(() => {
    conversationGenerationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    activeAgentMsgIdRef.current = null;
    setIsStreaming(false);
    setConnectionStatus("idle");
    setMessages([]);
    setCurrentPhase(undefined);
    setInvestigationStartTime(undefined);
    activeRrIdRef.current = undefined;
    pendingContextRef.current = [];
    // #167: "New conversation" abandons the persisted snapshot too. A
    // failed deletion must not report a successful reset — the snapshot
    // would resurrect on reload.
    if (history && history.store.clearConversationSnapshot() === false) return false;
    if (session) {
      contextIdRef.current = session.clearConversation();
      if (!contextIdRef.current) {
        setError(FRESH_CONTEXT_ERROR);
        return false;
      }
      return true;
    }
    contextIdRef.current = clearConsoleSessionState();
  }, [session, history]);

  return {
    messages,
    setMessages,
    isStreaming,
    error,
    setError,
    connectionStatus,
    sendMessage,
    cancelStream,
    clearHistory,
    investigationStartTime,
    currentPhase,
    setCurrentPhase,
    resetContext,
    addPendingContext,
    canSendMessage,
    getConversationGeneration,
    isConversationCurrent,
    /** #167: the current backend conversation/context id (snapshot carrier). */
    getConversationId: () => contextIdRef.current,
    /** D10: increments whenever a new rrId becomes live-observed. */
    liveRrIdVersion,
    /** D10: true only for rrIds observed on the live stream (or a new send). */
    isLiveRrId,
    /** D10: rrIds present in restored (not live-observed) content. */
    restoredRrIds: restored?.restoredRrIds ?? new Set<string>(),
    /** D7: restored snapshots render disconnected/read-only. */
    restoredInterrupted: restored?.interruptedAtSave ?? false,
    /** #167: true when a validated snapshot was hydrated for this owner. */
    restoredFromHistory: restored !== null,
  };
}
