import { useContext, useEffect, useRef, useState, useCallback } from "react";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import type { RRPhase } from "../lib/a2a-status-client";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";

const USE_MOCK = import.meta.env.VITE_MOCK_A2A === "true";

export type StatusConnection = "idle" | "connected" | "reconnecting" | "error" | "not_found";

export interface UseRRStatusResult {
  statusPhase: RRPhase | undefined;
  statusConnection: StatusConnection;
  statusMetadata: Record<string, unknown> | undefined;
  isTerminal: boolean;
  /**
   * True once the stream delivered a phase that can only follow a workflow
   * selection (AwaitingApproval/Executing/Verifying). A terminal RR alone is
   * NOT proof anything was executed — discovery failure or an unmatched
   * interactive session also completes the RR with nothing executed — so
   * callers gating decision controls need this observed-progression signal.
   */
  sawExecutionPhase: boolean;
}

const EXECUTION_PHASES: Set<RRPhase> = new Set(["AwaitingApproval", "Executing", "Verifying"]);

export function useRRStatus(rrId: string | undefined): UseRRStatusResult {
  const [statusPhase, setStatusPhase] = useState<RRPhase | undefined>(undefined);
  const [statusConnection, setStatusConnection] = useState<StatusConnection>("idle");
  const [statusMetadata, setStatusMetadata] = useState<Record<string, unknown> | undefined>(undefined);
  const [isTerminal, setIsTerminal] = useState(false);
  // The observation is scoped to the RR it was made on: a single state
  // object makes the rrId transition atomic, and the exposed value is
  // derived during render — otherwise the first render after an rrId
  // change briefly exposes the PREVIOUS RR's observation (CodeRabbit,
  // PR #286: RR A's AwaitingApproval disabled RR B's fresh decision card,
  // and WorkflowCards latches `executed` from actionTaken on mount).
  const [executionObserved, setExecutionObserved] = useState<{ rrId?: string; value: boolean }>({ value: false });
  const rrIdRef = useRef<string | undefined>(undefined);
  useEffect(() => { rrIdRef.current = rrId; }, [rrId]);
  const sawExecutionPhase = executionObserved.value && executionObserved.rrId === rrId;
  const abortRef = useRef<AbortController | null>(null);
  const prevRrIdRef = useRef<string | undefined>(undefined);
  const terminalRef = useRef(false);
  const everConnectedRef = useRef(false);
  const configCtx = useContext(ConfigContext);
  const authCtx = useContext(AuthContext);
  const lifecycle = authCtx?.lifecycle;

  const handlePhaseChange = useCallback((phase: RRPhase, metadata: Record<string, unknown>) => {
    if (!(lifecycle?.isCurrent() ?? true)) return;
    everConnectedRef.current = true;
    setStatusPhase(phase);
    setStatusMetadata(metadata);
    setStatusConnection("connected");
    if (EXECUTION_PHASES.has(phase)) setExecutionObserved({ rrId: rrIdRef.current, value: true });
  }, [lifecycle]);

  const handleTerminal = useCallback((_phase: RRPhase) => {
    if (!(lifecycle?.isCurrent() ?? true)) return;
    setIsTerminal(true);
    terminalRef.current = true;
  }, [lifecycle]);

  const handleError = useCallback((_error: Error) => {
    if (!(lifecycle?.isCurrent() ?? true)) return;
    if (everConnectedRef.current) {
      setStatusConnection("error");
    }
  }, [lifecycle]);

  const handleReconnecting = useCallback((_attempt: number) => {
    if (!(lifecycle?.isCurrent() ?? true)) return;
    // Avoid flashing "reconnecting" on the initial subscribe before any phase was delivered.
    if (everConnectedRef.current) {
      setStatusConnection("reconnecting");
    }
  }, [lifecycle]);

  const handleNotFound = useCallback(() => {
    if (!(lifecycle?.isCurrent() ?? true)) return;
    if (everConnectedRef.current) {
      setStatusConnection("not_found");
    }
    setIsTerminal(true);
    terminalRef.current = true;
  }, [lifecycle]);

  useEffect(() => {
    if (!rrId) {
      if (prevRrIdRef.current) {
        setStatusPhase(undefined);
        setStatusMetadata(undefined);
        setIsTerminal(false);
        setStatusConnection("idle");
        setExecutionObserved({ value: false });
        terminalRef.current = false;
        prevRrIdRef.current = undefined;
      }
      return;
    }

    if (rrId !== prevRrIdRef.current) {
      setStatusPhase(undefined);
      setStatusMetadata(undefined);
      setIsTerminal(false);
      setStatusConnection("idle");
      setExecutionObserved({ value: false });
      terminalRef.current = false;
      everConnectedRef.current = false;
    }
    prevRrIdRef.current = rrId;

    if (terminalRef.current) return;

    const controller = new AbortController();
    abortRef.current = controller;

    if (USE_MOCK) {
      mockStatusStream(controller.signal, handlePhaseChange, handleTerminal);
    } else {
      const startSubscription = async () => {
        let token: string | undefined;
        try {
          token = authCtx?.provider ? await authCtx.provider.getToken() : undefined;
        } catch { /* proceed without token */ }
        if (controller.signal.aborted || !(lifecycle?.isCurrent() ?? true)) return;
        await subscribeRRStatus(rrId, {
          onPhaseChange: handlePhaseChange,
          onError: handleError,
          onAuthenticationRequired: lifecycle
            ? () => lifecycle.invalidate("authentication-required")
            : undefined,
          onTerminal: handleTerminal,
          onNotFound: handleNotFound,
          onReconnecting: handleReconnecting,
          signal: controller.signal,
          idleTimeoutMs: 300_000,
          baseUrl: configCtx?.backendUrl,
          fetchFn: configCtx?.fetchFn as typeof fetch | undefined,
          token,
          isCurrent: () => lifecycle?.isCurrent() ?? true,
          requireBackendIncarnation: configCtx?.requireBackendIncarnation,
          onBackendIncarnation: (incarnation) => lifecycle?.observeBackendIncarnation?.(incarnation),
        });
      };
      startSubscription().catch((err) => {
        handleError(err instanceof Error ? err : new Error(String(err)));
      });
    }

    return () => {
      controller.abort();
    };
  }, [rrId, handlePhaseChange, handleError, handleTerminal, handleNotFound, handleReconnecting, configCtx, authCtx, lifecycle]);

  return { statusPhase, statusConnection, statusMetadata, isTerminal, sawExecutionPhase };
}

async function mockStatusStream(
  signal: AbortSignal,
  onPhaseChange: (phase: RRPhase, metadata: Record<string, unknown>) => void,
  onTerminal: (phase: RRPhase) => void,
) {
  const phases: Array<{ phase: RRPhase; metadata: Record<string, unknown>; delay: number }> = [
    { phase: "Investigating", metadata: {}, delay: 500 },
    { phase: "Executing", metadata: { workflow_id: "git-revert-v2" }, delay: 3000 },
    { phase: "Verifying", metadata: { ea_phase: "Stabilizing", stabilization_deadline: new Date(Date.now() + 30000).toISOString() }, delay: 4000 },
    { phase: "Verifying", metadata: { ea_phase: "Assessing" }, delay: 3000 },
    { phase: "Completed", metadata: { outcome: "Remediated" }, delay: 3000 },
  ];

  for (const step of phases) {
    if (signal.aborted) return;
    await new Promise((r) => setTimeout(r, step.delay));
    if (signal.aborted) return;
    onPhaseChange(step.phase, step.metadata);
    if (step.phase === "Completed") {
      onTerminal(step.phase);
      return;
    }
  }
}
