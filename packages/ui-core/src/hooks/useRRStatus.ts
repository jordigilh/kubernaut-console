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
  /**
   * #295: true when the backend answered every subscribe attempt for this RR
   * with rr_not_found BEFORE any phase was ever delivered. This is
   * indistinguishable from an RR-visibility race (the status subscription can
   * legitimately race the RR's own creation/registration), so unlike a
   * connected not_found it does NOT permanently settle the hook: the owner's
   * rr-watchdog keeps calling resync() to retry it, bounded by its own
   * deadline. Tier-1 semantics are unchanged — isTerminal/isTerminal state is
   * exactly as before; this flag merely lets the watchdog re-arm against the
   * latch.
   */
  neverConnectedNotFound: boolean;
  /**
   * #295: abort the current status subscription (if any) and open a fresh
   * one. The autonomous kubernaut_remediate path can race the backend's
   * AwaitingApproval transition by ~300ms (the confirmation reply closing the
   * chat stream is the earliest moment the browser knows the rr_id), and a
   * subscription that died or never connected fails SILENTLY (handleError
   * only records state once a phase was delivered). The backend replays the
   * RR's current phase + approval_request_name on EVERY subscribe, so each
   * resync re-delivers everything the AwaitingApproval fallback chain needs
   * (kubernaut pkg/apifrontend/handler/status_handler.go writeStatusUpdate on
   * handleSubscribe). No-op when there is no rrId, in USE_MOCK builds, or
   * when the RR is genuinely terminal — except a never-connected not_found
   * latch, which resync clears so the retry can proceed.
   */
  resync: () => void;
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
  // #295: bumping this nonce tears down and re-opens the status subscription
  // (the effect cleanup aborts the controller; the re-run re-subscribes).
  const [resyncNonce, setResyncNonce] = useState(0);
  // #295: mirror of neverConnectedNotFoundRef for render — the hook must not
  // read refs during render (react-hooks/refs), and consumers need the
  // latch to re-render the owner's watchdog gate. Kept in lockstep with the
  // ref in each writer/clearer below.
  const [neverConnectedNotFound, setNeverConnectedNotFound] = useState(false);
  // #295: every subscribe attempt answered rr_not_found before any phase was
  // delivered — see UseRRStatusResult.neverConnectedNotFound.
  const neverConnectedNotFoundRef = useRef(false);
  const rrIdRef = useRef<string | undefined>(undefined);
  useEffect(() => { rrIdRef.current = rrId; }, [rrId]);
  const sawExecutionPhase = executionObserved.value && executionObserved.rrId === rrId;
  const abortRef = useRef<AbortController | null>(null);
  const prevRrIdRef = useRef<string | undefined>(undefined);
  const terminalRef = useRef(false);
  const everConnectedRef = useRef(false);
  // #295: resync is ref-only + setState, so a stable identity never
  // tangentially re-triggers the subscribe effect or owner effects.
  const resync = useCallback(() => {
    if (!rrIdRef.current || USE_MOCK) return;
    if (terminalRef.current && !neverConnectedNotFoundRef.current) return;
    if (neverConnectedNotFoundRef.current) {
      // Clear the pre-connect not_found latch (refs synchronously — the
      // subscribe effect's terminalRef guard runs before the state flush —
      // plus the state so owner consumers of isTerminal re-converge). A
      // STILL-missing RR just re-latches on the next not_found; retries are
      // bounded by the owner's watchdog deadline.
      neverConnectedNotFoundRef.current = false;
      setNeverConnectedNotFound(false);
      terminalRef.current = false;
      setIsTerminal(false);
    }
    setResyncNonce((nonce) => nonce + 1);
  }, []);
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
    } else {
      // #295: not a single phase was ever delivered — this is
      // indistinguishable from the subscribe racing the RR's own creation.
      // Record it for the owner's watchdog (resync clears it); the terminal
      // treatment below is unchanged (#286 / Tier-1 semantics).
      neverConnectedNotFoundRef.current = true;
      setNeverConnectedNotFound(true);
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
      neverConnectedNotFoundRef.current = false;
      setNeverConnectedNotFound(false);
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
  }, [rrId, resyncNonce, handlePhaseChange, handleError, handleTerminal, handleNotFound, handleReconnecting, configCtx, authCtx, lifecycle]);

  return { statusPhase, statusConnection, statusMetadata, isTerminal, sawExecutionPhase, neverConnectedNotFound, resync };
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
