import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AuthContext, AuthenticationRequiredError, AuthenticationSupersededError, AuthenticationUnavailableError, type AuthLifecycle, type KubernautAuthProvider, type KubernautUser } from "../providers/auth";
import { ConfigContext, type KubernautConfig } from "../providers/config";
import { checkConsoleAccess } from "../lib/access-check";
import { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "../lib/auth-notifications";
import { BackendContractUnavailableError, readBackendIncarnation } from "../lib/backend-contract";
import { type ChatOwnerScopeProp } from "./ChatContainer";
import { InvestigationChatHostProvider } from "./InvestigationChatHost";
import { chatContainerPresenter } from "./chat-surface-chat-container-wiring";
import { InvestigationRouteBridgeProvider, useInvestigationRouteBridgeState } from "./chat-surface-route-bridge";
import { ChatOwnerBoundary, ChatSurface, ChatSurfaceContext, type ChatSurfacePhase, type ChatSurfaceValue } from "./chat-surface";
import { deriveChatHistoryScopeKeys, derivePrincipalHash, fenceSessionDrawers, isIdentityLossSweepReason, removeSessionDrawers, sweepScopedChatHistory, writeSessionFenceThenSweep, type ChatHistoryScopeKeys } from "../lib/chat-history-store";

export interface KubernautChatProps {
  authProvider: KubernautAuthProvider;
  config: KubernautConfig;
  /**
   * #238: children-composition mode. When present, children render in
   * EVERY phase (so the console never unmounts on auth errors) above a
   * ChatSurfaceContext the host slot consumes; the shared owner — one
   * McpClient, one stream, one draft — stays mounted above the children
   * and only the presenter is route-scoped (F7). Without children,
   * today's exact behavior is preserved.
   */
  children?: ReactNode;
  /**
   * #238: re-attempts the owner/provider subtree after a crash on a
   * session change (the approvals session generation) so degraded
   * children never hold a stale snapshot past a session fence.
   */
  lifecycleResetKey?: string;
}

// console#48 / kubernaut#1919: gate rendering behind AF's coarse-grained
// console-access authorization check (GET /a2a/access), not just per-tool
// SAR. A user with valid OIDC credentials but zero Kubernaut tool grants
// would otherwise see the full chat shell and only discover they can't do
// anything once every action starts failing one by one. This lives in the
// shared KubernautChat component (not packages/standalone/App.tsx) so it
// covers every consumer -- standalone, plugin-backstage, plugin-ocm -- for
// free, since they all mount through this single integration point.
// console#48: in mock-A2A mode (standalone/accessibility E2E, local `pnpm dev`)
// there is no real AF backend to answer GET /a2a/access, so the fail-closed
// check would otherwise always resolve to "access-error" and block every
// consumer of the mocked backend. Mirrors the existing VITE_MOCK_A2A bypass
// in ProxyAuthProvider.getUser() / useChat.ts / useRRStatus.ts.
const USE_MOCK = import.meta.env.VITE_MOCK_A2A === "true";

function hasTrustedPrincipalKey(user: KubernautUser): boolean {
  return typeof user?.principalKey === "string" && user.principalKey.trim().length > 0;
}

export function KubernautChat({ authProvider, config, children, lifecycleResetKey }: KubernautChatProps) {
  const [phase, setPhase] = useState<ChatSurfacePhase>("loading");
  const [user, setUser] = useState<KubernautUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authRetry, setAuthRetry] = useState(0);
  const [verifiedSource, setVerifiedSource] = useState<{ provider: KubernautAuthProvider; backendUrl: string } | null>(null);
  const [lifecycle, setLifecycle] = useState<AuthLifecycle | null>(null);
  const generationRef = useRef(0);
  const activeGenerationRef = useRef(0);
  const lifecycleActiveRef = useRef(false);
  const sourceRef = useRef<{ provider: KubernautAuthProvider; backendUrl: string } | null>(null);
  const cleanupPendingRef = useRef(false);
  const principalKeyRef = useRef<string | undefined>(undefined);
  const activeAuthSessionRef = useRef<string | undefined>(undefined);

  const backendIncarnationRef = useRef<string | undefined>(undefined);
  // #392 round-2 (arch finding: incarnation restart inherits armed intent):
  // the historyScope memo and the bridge hook are declared ABOVE
  // invalidateLifecycle so that every lifecycle invalidation — including the
  // backend-incarnation path (observeBackendIncarnation calls
  // invalidateLifecycle directly, never the gated effect's
  // invalidateForGeneration) — clears the pending workspace-open slot: the
  // intent's authorization dies with the lifecycle that armed it. The
  // source-change teardown paths and the lifecycleResetKey remount clear
  // separately (see the layout effect, the cleanup-pending branch, and the
  // resetKey effect below). The bridge state lives above the keyed host, so
  // nothing else can clear it.
  // Memoized scope: the provider's preparation effect keys off this object's
  // identity — an inline literal would re-run the sweeps (and could erase a
  // newer owner's partition from a stale-session tab) on every re-render.
  // #392: the hook stamps it on every workspace-open request (the intent's
  // ownerScope provenance).
  const historyScope = useMemo<ChatOwnerScopeProp | undefined>(
    // eslint-disable-next-line react-hooks/preserve-manual-memoization -- manual memo is intentional and identity-stable (the provider's preparation effect keys off this object's identity; a React-compiler re-memo must not churn it)
    () => (user?.authSession ? { source: config.backendUrl, principal: user.principalKey, session: user.authSession } : undefined),
    [config.backendUrl, user?.principalKey, user?.authSession],
  );
  const { bridge, mountedRoute, navigateToInvestigation, pendingWorkspaceOpen, consumeWorkspaceOpen, resetWorkspaceOpen, clearWorkspaceOpen } = useInvestigationRouteBridgeState(historyScope);

  // #167: outgoing-scope capture for the D9 sweep, stashed before the refs
  // are cleared/overwritten; consumed by the source-change cleanup branch.
  const pendingSweepRef = useRef<{ source: string; principal: string; keys: ChatHistoryScopeKeys | undefined } | undefined>(undefined);
  const activeHistoryKeysRef = useRef<ChatHistoryScopeKeys | undefined>(undefined);
  // #167 (D11 race): the pre-derivation promise for the outgoing scope. A
  // same-principal session rotation can arrive before
  // deriveChatHistoryScopeKeys settles; the auth-session-replaced cleanup
  // then rides this promise so the outgoing session's own drawers are
  // still removed.
  const historyKeysDerivationRef = useRef<Promise<ChatHistoryScopeKeys | null> | null>(null);
  // #167 (D9 retry): a failed identity-loss sweep is retried from the
  // cleanup branch after the auth-error retry gate succeeds.
  const pendingHistorySweepRetryRef = useRef<{ mode: "all" | "restricted"; principalHash?: string; ownDrawerPrefix?: string } | undefined>(undefined);
  const isGenerationCurrent = useCallback((generation: number) => (
    lifecycleActiveRef.current &&
    generationRef.current === generation &&
    activeGenerationRef.current === generation
  ), []);

  const invalidateLifecycle = useCallback((reason = "authenticated lifecycle replaced", message?: string, generation?: number): boolean => {
    // A superseded generation has no cleanup obligation here — the
    // successor transition owns it (true, never a navigation blocker).
    if (generation === undefined || !isGenerationCurrent(generation)) return true;
    // #392 round-2 (arch finding): every valid lifecycle invalidation clears
    // the pending workspace-open slot — the intent's authorization is bound
    // to the lifecycle that armed it, and the bridge state survives the
    // keyed-host remount. Covers sign-out (which also clears in the lifetime
    // subscription for the pre-navigation fence), principal/session
    // replacement, authentication-unavailable/required, AND the
    // backend-incarnation restart path (unchanged login identity) that the
    // ownerScope stamp alone cannot distinguish.
    clearWorkspaceOpen();
    lifecycleActiveRef.current = false;
    backendIncarnationRef.current = undefined;
    // #167: capture the outgoing principal before clearing (D9).
    const outgoingPrincipal = principalKeyRef.current;
    principalKeyRef.current = undefined;
    setLifecycle(null);
    setUser(null);
    setVerifiedSource(null);

    // #167 (D9): register the pending history sweep BEFORE attempting the
    // storage operations — if a sweep throws, the retry gate must still
    // repeat it once storage recovers.
    const ownScopeKeys = activeHistoryKeysRef.current;
    // Capture the outgoing scope's pending derivation before any ref clear:
    // the deferred removal below may need it after this lifecycle ends.
    const pendingDerivation = historyKeysDerivationRef.current;
    if (isIdentityLossSweepReason(reason)) {
      pendingHistorySweepRetryRef.current = reason === "principal-replaced"
        ? { mode: "restricted", principalHash: ownScopeKeys?.tombstone }
        : { mode: "all", ownDrawerPrefix: ownScopeKeys?.drawerPrefix };
    } else if (reason === "auth-session-replaced") {
      // A verified session becoming unscoped (successor has no authSession,
      // so no mount-time stale-partition sweep will run) still cleans up the
      // outgoing session's own drawers (ADR-014 §2: N drawers per session):
      // fence then delete each (best-effort; the TTL sweep remains the
      // backstop).
      const removeOwnDrawers = (keys: ChatHistoryScopeKeys) => {
        // CodeRabbit #360 round 3: accessing window.localStorage ITSELF can
        // throw in sandboxed contexts (before removeSessionDrawers' internal
        // guards ever run). Best-effort by design: the lifecycle transition
        // must complete either way; the TTL sweep covers the leftovers.
        try {
          removeSessionDrawers(localStorage, keys.drawerPrefix, Date.now());
        } catch { /* best-effort; TTL sweep covers */ }
      };
      if (ownScopeKeys) {
        removeOwnDrawers(ownScopeKeys);
      } else if (pendingDerivation) {
        // #167 (D11 race): the rotation arrived before the pre-derivation
        // settled. Ride the pending derivation for the OUTGOING scope — it
        // can only ever resolve to that scope's keys, so a successor's
        // partition is never touched.
        void pendingDerivation.then((keys) => {
          if (keys) removeOwnDrawers(keys);
        });
      }
    }

    try {
      cleanupPendingRef.current = false;
      // #294 (ADR-011): the legacy tab-global sessionStorage sweep
      // (clearConsoleSessionState) was removed with the deprecated
      // standalone chat path; the #167 history sweeps below are the
      // production conversation-state cleanup.
      // #167 (D9): identity-loss-only sweep. Transient/retryable failures
      // (authentication-unavailable, backend-incarnation-*) never destroy
      // history — auth loading during reload is not explicit logout.
      if (isIdentityLossSweepReason(reason)) {
        const runSweep = () => {
          if (reason === "principal-replaced") {
            const principalHash = activeHistoryKeysRef.current?.tombstone;
            if (outgoingPrincipal && principalHash) {
              sweepScopedChatHistory(localStorage, { mode: "restricted", principalHash });
            } else if (outgoingPrincipal) {
              // Derivation race (D9): derive the outgoing principal's hash
              // and run the sweep asynchronously. Guarded against a
              // successor: the deferred sweep only runs while no newer
              // lifecycle generation has started (a same-principal
              // re-login within the window must not be swept).
              const capturedGeneration = generation;
              const outgoingSource = config.backendUrl;
              void derivePrincipalHash(outgoingSource, outgoingPrincipal)
                .then((hash) => {
                  if (!hash) return;
                  if (generationRef.current !== capturedGeneration) return; // successor started
                  try {
                    sweepScopedChatHistory(localStorage, { mode: "restricted", principalHash: hash });
                  } catch {
                    pendingHistorySweepRetryRef.current = { mode: "restricted", principalHash: hash };
                  }
                })
                .catch(() => { /* best-effort; TTL sweep covers */ });
              return;
            }
          } else {
            // Round 15 M7 + Round 16 R16-4 (CodeRabbit re-review): the
            // session-wide fence FIRST, then the sweep — with QUOTA
            // recovery: when a full origin rejects the fence write, the
            // sweep runs first (its own recovery reclaims the condemned
            // drawers' space, as the merge base did) and the fence write
            // retries; any failure throws BEFORE cleanup reports success
            // (the pending retry ref stays set — it is cleared only on
            // success below). Non-quota denials never sweep.
            if (ownScopeKeys) {
              writeSessionFenceThenSweep(localStorage, ownScopeKeys.drawerPrefix, Date.now(), () => sweepScopedChatHistory(localStorage, { mode: "all" }));
            } else {
              sweepScopedChatHistory(localStorage, { mode: "all" });
            }
          }
          // Own-scope fence via the strict merge helper: the capped
          // writeChatHistoryTombstone would rewrite the list at 16 entries
          // and discard fences the sweep just wrote for >16 keys.
          // ADR-014 §2: fence every drawer of the outgoing session.
          if (ownScopeKeys) fenceSessionDrawers(localStorage, ownScopeKeys.drawerPrefix, Date.now());
        };
        const deferred = reason === "principal-replaced" && outgoingPrincipal && !activeHistoryKeysRef.current?.tombstone;
        // A throw propagates to the outer catch's retry gate; the pending
        // retry ref (registered before the storage clear) stays set so the
        // gate's retry repeats the sweep. The deferred path re-registers on
        // async failure.
        runSweep();
        if (!deferred) pendingHistorySweepRetryRef.current = undefined;
      }
      activeHistoryKeysRef.current = undefined;
      // The pending derivation was captured above if the deferred
      // auth-session-replaced removal needs it; drop the ref with the keys.
      historyKeysDerivationRef.current = null;
    } catch {
      cleanupPendingRef.current = true;
      // #294: the catch guards the #167 scoped-history sweep/fence writes
      // (the legacy console-session-storage clear retired with the legacy path).
      setAuthError("Unable to clear conversation history from this browser. Reload to retry.");
      setPhase("auth-error");
      // Local cleanup FAILED: the phase moved to auth-error with the retry
      // gate — sign-out callers must preventDefault, not navigate away.
      return false;
    }

    if (reason === "authentication-required") {
      notifyAuthLifecycleChanged("signout-started");
      setAuthError("Authentication required. Sign in again.");
      setPhase("auth-error");
      window.location.href = "/oauth2/sign_in";
      return true;
    }

    if (reason === "authentication-unavailable") {
      setAuthError(message ?? "Unable to verify authentication. Retry.");
      setPhase("auth-error");
      return true;
    }

    if (reason === "backend-incarnation-unavailable") {
      setAuthError(message ?? "Unable to verify backend lifecycle. Retry.");
      setPhase("auth-error");
      return true;
    }

    setAuthError(null);
    setPhase("loading");
    setAuthRetry((value) => value + 1);
    return true;
  }, [isGenerationCurrent, config.backendUrl, clearWorkspaceOpen]);

  const observeBackendIncarnation = useCallback((incarnation: string | null, generation: number) => {
    if (!isGenerationCurrent(generation)) return;
    if (!config.requireBackendIncarnation || USE_MOCK) return;
    if (!incarnation) {
      invalidateLifecycle("backend-incarnation-unavailable", undefined, generation);
      return;
    }
    const previous = backendIncarnationRef.current;
    if (!previous) {
      backendIncarnationRef.current = incarnation;
      return;
    }
    if (previous !== incarnation) {
      invalidateLifecycle("backend-incarnation-changed", undefined, generation);
    }
  }, [config.requireBackendIncarnation, invalidateLifecycle, isGenerationCurrent]);

  // Invalidate the previous source during commit, before passive effects can
  // let an older getUser() completion mutate the successor lifecycle.
  useLayoutEffect(() => {
    const previous = sourceRef.current;
    if (!previous) {
      sourceRef.current = { provider: authProvider, backendUrl: config.backendUrl };
      return;
    }
    if (previous.provider === authProvider && previous.backendUrl === config.backendUrl) return;

    const generation = ++generationRef.current;
    activeGenerationRef.current = generation;
    lifecycleActiveRef.current = false;
    // #392 round-2 synthesis (arch inherited-intent): the source-change
    // teardown bypasses invalidateLifecycle — clear the pending
    // workspace-open slot here too; the bridge state lives above the keyed
    // host, so an armed verdict must not survive a source swap.
    clearWorkspaceOpen();
    // #167: stash the outgoing scope before the refs are overwritten — the
    // passive effect's cleanup branch consumes it for the D9 restricted sweep.
    pendingSweepRef.current = {
      source: previous.backendUrl,
      principal: principalKeyRef.current ?? "",
      keys: activeHistoryKeysRef.current,
    };
    backendIncarnationRef.current = undefined;
    principalKeyRef.current = undefined;
    cleanupPendingRef.current = true;
    sourceRef.current = { provider: authProvider, backendUrl: config.backendUrl };
  }, [authProvider, config.backendUrl]);

  useEffect(() => {
    const generation = ++generationRef.current;
    activeGenerationRef.current = generation;
    const sourceChanged = sourceRef.current !== null && (
      sourceRef.current.provider !== authProvider || sourceRef.current.backendUrl !== config.backendUrl
    );
    sourceRef.current = { provider: authProvider, backendUrl: config.backendUrl };
    lifecycleActiveRef.current = false;
    backendIncarnationRef.current = undefined;
    principalKeyRef.current = undefined;
    const isCurrent = () => isGenerationCurrent(generation);
    const invalidateForGeneration = (reason?: string, message?: string): boolean => {
      return invalidateLifecycle(reason, message, generation);
    };
    const observeForGeneration = (incarnation: string | null) => {
      observeBackendIncarnation(incarnation, generation);
    };

    if (sourceChanged) cleanupPendingRef.current = true;

    if (cleanupPendingRef.current) {
      // #392 round-2 synthesis: same teardown class — clear the slot.
      clearWorkspaceOpen();
      setUser(null);
      setVerifiedSource(null);
      try {
        // #294 (ADR-011): the legacy tab-global sessionStorage keys and their
        // clearConsoleSessionState() sweep were removed with the deprecated
        // standalone chat path — no reader or writer of those keys remains.
        // #167 (D9): source-change sweep — restricted to the outgoing
        // {source, principal} partitions; idempotent under this effect's
        // StrictMode/authRetry re-runs (pendingSweepRef is consumed once).
        const pending = pendingSweepRef.current;
        pendingSweepRef.current = undefined;
        if (pending?.principal && pending.keys) {
          sweepScopedChatHistory(localStorage, { mode: "restricted", principalHash: pending.keys.tombstone });
        } else if (pending?.principal) {
          // Derivation race (D9): derive the outgoing scope's hash and run
          // the restricted sweep asynchronously, guarded against successors.
          const capturedGeneration = generationRef.current;
          void derivePrincipalHash(pending.source, pending.principal)
            .then((hash) => {
              if (!hash) return;
              if (generationRef.current !== capturedGeneration) return; // successor started
              try {
                sweepScopedChatHistory(localStorage, { mode: "restricted", principalHash: hash });
              } catch {
                pendingHistorySweepRetryRef.current = { mode: "restricted", principalHash: hash };
              }
            })
            .catch(() => { /* best-effort; TTL sweep covers */ });
        }
        // #167 (D9 retry): repeat a failed identity-loss sweep on retry.
        const retrySweep = pendingHistorySweepRetryRef.current;
        pendingHistorySweepRetryRef.current = undefined;
        if (retrySweep) {
          try {
            // Round 15 M7 + Round 16 R16-4: the session-wide fence first,
            // inside THIS try so a fence-write failure (or a quota-recovery
            // sweep failure) re-registers the pending sweep (the retry ref
            // was cleared above; only this catch restores it) — cleanup
            // fails BEFORE any fence claim of success. Non-quota denials
            // never sweep; quota errors reclaim via the sweep then retry
            // the fence.
            const sweepForRetry = () => {
              if (retrySweep.mode === "restricted" && retrySweep.principalHash) {
                sweepScopedChatHistory(localStorage, { mode: "restricted", principalHash: retrySweep.principalHash });
              } else if (retrySweep.mode === "all") {
                sweepScopedChatHistory(localStorage, { mode: "all" });
              }
            };
            if (retrySweep.ownDrawerPrefix) {
              writeSessionFenceThenSweep(localStorage, retrySweep.ownDrawerPrefix, Date.now(), sweepForRetry);
            } else {
              sweepForRetry();
            }
            // ADR-014 §2: fence every drawer of the outgoing session (the
            // single own-snapshot fence generalized to N drawers).
            if (retrySweep.ownDrawerPrefix) {
              fenceSessionDrawers(localStorage, retrySweep.ownDrawerPrefix, Date.now());
            }
          } catch {
            pendingHistorySweepRetryRef.current = retrySweep; // keep pending for the next retry
            throw new Error("chat history sweep failed");
          }
        }
        activeHistoryKeysRef.current = undefined;
        historyKeysDerivationRef.current = null;
        cleanupPendingRef.current = false;
      } catch {
        // This effect is the boundary that can prove storage cleanup failed;
        // render the retry gate before any successor chat can mount.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setAuthError("Unable to clear conversation history from this browser. Reload to retry.");
        setPhase("auth-error");
        return;
      }
    }

    lifecycleActiveRef.current = true;
    const currentLifecycle: AuthLifecycle = {
      generation,
      isCurrent,
      invalidate: invalidateForGeneration,
      observeBackendIncarnation: observeForGeneration,
    };
    setLifecycle(currentLifecycle);

    (async () => {
      let resolvedUser: KubernautUser;
      try {
        resolvedUser = await authProvider.getUser();
      } catch (err) {
        if (!isCurrent()) return;
        if (err instanceof AuthenticationSupersededError) {
          return;
        }
        if (err instanceof AuthenticationRequiredError) {
          invalidateForGeneration("authentication-required");
          return;
        }
        invalidateForGeneration(
          "authentication-unavailable",
          err instanceof AuthenticationUnavailableError || err instanceof Error
            ? err.message
            : "Unable to verify authentication. Retry.",
        );
        return;
      }
      if (!isCurrent()) return;
      if (!hasTrustedPrincipalKey(resolvedUser)) {
        invalidateForGeneration("authentication-unavailable", "Authentication provider returned no trusted principal identity");
        return;
      }

      if (config.requireBackendIncarnation && !USE_MOCK) {
        try {
          const incarnation = await readBackendIncarnation({
            baseUrl: config.backendUrl,
            fetchFn: config.fetchFn,
          });
          if (!isCurrent()) return;
          backendIncarnationRef.current = incarnation;
        } catch (err) {
          if (!isCurrent()) return;
          invalidateForGeneration(
            "backend-incarnation-unavailable",
            err instanceof BackendContractUnavailableError ? err.message : "Unable to verify backend lifecycle",
          );
          return;
        }
      }

      if (!isCurrent()) return;
      principalKeyRef.current = resolvedUser.principalKey;
      activeAuthSessionRef.current = resolvedUser.authSession;
      setUser(resolvedUser);
      // #167: pre-derive the history keys for the verified scope so the D9
      // restricted sweep can run synchronously at invalidation time. The
      // promise is kept so a rotation racing the derivation can still
      // remove the outgoing session's own snapshot (D11).
      if (resolvedUser.authSession) {
        const derivation = deriveChatHistoryScopeKeys({ source: config.backendUrl, principal: resolvedUser.principalKey, session: resolvedUser.authSession });
        historyKeysDerivationRef.current = derivation;
        void derivation.then((keys) => { if (isCurrent()) activeHistoryKeysRef.current = keys ?? undefined; });
      }

      if (USE_MOCK) {
        setVerifiedSource({ provider: authProvider, backendUrl: config.backendUrl });
        setPhase("ready");
        notifyAuthLifecycleChanged();
        return;
      }

      // The access check is always required: GET /a2a/access is called on
      // every mount and the chat shell only renders on a clean "allowed".
      // The API frontend controls the behavior server-side
      // (consoleAccessAuthorizationCheckEnabled) — there is no client-side
      // toggle to skip it.
      const access = await checkConsoleAccess({
        baseUrl: config.backendUrl,
        getToken: () => authProvider.getToken(),
      });
      if (!isCurrent()) return;
      setVerifiedSource({ provider: authProvider, backendUrl: config.backendUrl });

      // Fail closed: only a clean "allowed" mounts the chat shell. A
      // network/5xx/401 "error" result does not default to rendering chat.
      const nextPhase = access === "allowed" ? "ready" : access === "denied" ? "access-denied" : "access-error";
      setPhase(nextPhase);
      if (nextPhase === "ready") notifyAuthLifecycleChanged();
    })();

    return () => {
      if (isGenerationCurrent(generation)) lifecycleActiveRef.current = false;
    };
  }, [authProvider, config.backendUrl, config.fetchFn, config.requireBackendIncarnation, authRetry, invalidateLifecycle, isGenerationCurrent, observeBackendIncarnation]);

  // #373 cutover (plan v6): the investigation route bridge — the routed
  // console reports the mounted workspace rrId and registers its
  // rrId→workspace navigator; both feed InvestigationChatHostProvider
  // (mountedRouteSessionId for rules 3/7, onNavigateToInvestigation for
  // rule 5's "Open panel →"). The bridge state lives HERE (above the
  // keyed host) so a provider remount never loses the mounted route.
  // (historyScope + the bridge hook live ABOVE invalidateLifecycle, which
  // clears the pending workspace-open slot — see the hoist comment at the
  // top of the component.)

  // #392 CodeRabbit Minor (r4993674279): the auth-lifecycle SUBSCRIPTION must
  // stay active for the bridge's full lifetime — the pending workspace-open
  // intent's sign-out fence lives in the handler below, and the previous
  // shape subscribed only while phase==="ready" with a verified source, so
  // an auth-unavailable window left a pending intent unreachable by a later
  // cross-tab sign-out (the bridge state survives the phase transition).
  // Split: this lifetime subscription dispatches through a REF that the
  // gated revalidation effect (below) installs when its machinery is live —
  // revalidation stays phase-gated, sign-out clearing never lapses, and
  // there is still exactly ONE channel (no second BroadcastChannel).
  const authLifecycleDispatchRef = useRef<{
    revalidate: () => void;
    invalidate: (reason?: string, message?: string) => void;
  } | null>(null);

  // #392 round-2 synthesis (arch inherited-intent): a lifecycleResetKey change
  // remounts the host beneath ChatOwnerBoundary WITHOUT invalidateLifecycle —
  // and the bridge slot lives above the boundary, so it must be cleared from
  // HERE or the remounted host inherits an armed verdict under unchanged
  // storage identity. ANY key inequality clears, including REMOVAL
  // (string -> undefined resets the boundary the same as a swap — CodeRabbit
  // r4994311324); the mount-time run is a no-op (prev starts at the current
  // key, and a fresh mount carries no pending intent).
  const prevResetKeyRef = useRef(lifecycleResetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === lifecycleResetKey) return;
    prevResetKeyRef.current = lifecycleResetKey;
    clearWorkspaceOpen();
  }, [lifecycleResetKey, clearWorkspaceOpen]);

  useEffect(() => {
    const unsubscribe = subscribeAuthLifecycleNotifications((notification) => {
      if (notification?.action === "signout-started") {
        // A sign-out notification is sent before navigation can complete. Do
        // not leave the old tab's private transcript visible while the server
        // invalidates the cookie; fence and clear first, then authenticate a
        // fresh blank lifecycle. #167 (D9): the named reason triggers the
        // identity-loss history sweep in every receiving tab.
        // #389/#392: the pending workspace-open intent clears with the
        // fence — the bridge state lives above the keyed provider, so the
        // provider remount alone cannot; reusing THIS subscription (not a
        // second channel) keeps one emit recipient per broadcast, and the
        // subscription now outlives the ready phase so a pending intent can
        // never survive a sign-out that lands outside it. The invalidate
        // dispatch no-ops when no verified lifecycle is current (nothing to
        // sweep — the host is not mounted; the call still returns true, a
        // superseded generation's cleanup belonging to the successor).
        // A RECEIVING tab discards the boolean by design: it has no
        // navigation to block — the dispatch-ref type stays void.
        clearWorkspaceOpen();
        authLifecycleDispatchRef.current?.invalidate("signout-started");
        return;
      }
      // Revalidation stays gated: the dispatch ref is installed only by the
      // ready-phase effect below, so auth-changed events arriving during
      // non-ready windows (including this component's OWN notifications)
      // are a no-op.
      authLifecycleDispatchRef.current?.revalidate();
    });
    return unsubscribe;
  }, [clearWorkspaceOpen]);

  useEffect(() => {
    if (
      phase !== "ready" ||
      verifiedSource?.provider !== authProvider ||
      verifiedSource.backendUrl !== config.backendUrl
    ) {
      return;
    }

    if (!lifecycle) return;
    const generation = lifecycle.generation;
    let revalidationPending = false;
    let revalidationRequested = false;
    let disposed = false;
    const isCurrent = () => !disposed && isGenerationCurrent(generation);
    const invalidateForGeneration = (reason?: string, message?: string): boolean => {
      return invalidateLifecycle(reason, message, generation);
    };

    const revalidate = async () => {
      if (!isCurrent()) return;
      if (revalidationPending) {
        revalidationRequested = true;
        return;
      }
      revalidationPending = true;
      try {
         const verifiedUser = await authProvider.getUser();
         if (!isCurrent()) return;
         if (!hasTrustedPrincipalKey(verifiedUser)) {
          invalidateForGeneration("authentication-unavailable", "Authentication provider returned no trusted principal identity");
          return;
        }

         if (config.requireBackendIncarnation && !USE_MOCK) {
           const incarnation = await readBackendIncarnation({
             baseUrl: config.backendUrl,
             fetchFn: config.fetchFn,
           });
           if (!isCurrent()) return;
           observeBackendIncarnation(incarnation, generation);
           if (!isCurrent()) return;
         }

         if (revalidationRequested) return;
         // #167 (D11): a same-principal authSession change is a session
         // replacement and routes through invalidation (never a silent
         // provider remount); a different principal is a scope replacement.
         if (verifiedUser.principalKey !== principalKeyRef.current) {
           invalidateForGeneration("principal-replaced");
           return;
         }
         if (verifiedUser.authSession !== activeAuthSessionRef.current) {
           invalidateForGeneration("auth-session-replaced");
           return;
         }
         setUser(verifiedUser);
      } catch (err) {
        if (!isCurrent() || err instanceof AuthenticationSupersededError) return;
        if (err instanceof AuthenticationRequiredError) {
          invalidateForGeneration("authentication-required");
          return;
        }
        invalidateForGeneration(
          "authentication-unavailable",
          err instanceof AuthenticationUnavailableError || err instanceof Error
            ? err.message
            : "Unable to verify authentication. Retry.",
        );
      } finally {
        revalidationPending = false;
        if (revalidationRequested && isCurrent()) {
          revalidationRequested = false;
          void revalidate();
        }
      }
    };

    // #392: install the dispatch for the lifetime subscription above. The
    // ref is cleared in cleanup, so a superseded lifecycle's closures can
    // never be invoked after its effect run ends (currency is inherent —
    // the dispatch only exists while this run is live).
    authLifecycleDispatchRef.current = {
      revalidate: () => { void revalidate(); },
      invalidate: invalidateForGeneration,
    };
    return () => {
      disposed = true;
      authLifecycleDispatchRef.current = null;
    };
  }, [authProvider, config.backendUrl, config.fetchFn, config.requireBackendIncarnation, invalidateLifecycle, isGenerationCurrent, observeBackendIncarnation, phase, verifiedSource, lifecycle]);

  // #238: the chat's own retry (unchanged behavior; stable so the surface
  // value does not churn) and the base ChatSurfaceContext value —
  // memoized so KubernautChat re-renders never re-render surface
  // consumers. #358 (ADR-014 Rev 1): no Presenter is exposed on the
  // surface — the investigation panel + single popover (the
  // InvestigationChatHostProvider below) own the single presenter; the
  // workspace opens sessions through useInvestigationChatHost. The ready
  // phase still requires the owner to be really bound to THIS source
  // (phase ready AND a current lifecycle AND the verified source matches
  // this provider/backend); in a provider/backendUrl swap transient the
  // surface reports loading — the honest phase (CodeRabbit review, minor).
  const retryAuth = useCallback(() => {
    setAuthError(null);
    setPhase("loading");
    setAuthRetry((value) => value + 1);
  }, []);
  const ownerReady = phase === "ready"
    && lifecycle !== null
    && verifiedSource?.provider === authProvider
    && verifiedSource.backendUrl === config.backendUrl;
  const hostSurface = useMemo<ChatSurfaceValue>(
    () => ({
      phase: ownerReady ? "ready" : (phase === "ready" ? "loading" : phase),
      Surface: ChatSurface,
      error: phase === "auth-error" ? authError : null,
      retry: retryAuth,
      // #392: the owner's persistence scope — the terminal history view's
      // primary lookup partition (the one the owner's store writes).
      historyScope,
    }),
    [ownerReady, phase, authError, retryAuth, historyScope],
  );

  // #373 cutover (plan v6): the investigation route bridge is consumed
  // ABOVE the auth-lifecycle effect (see the hoisted destructure).

  // #238 children-composition mode: children render in EVERY phase and
  // consume the surface context in the host slot; non-ready phases keep
  // their D9 surfaces (rendered by the slot via the context — never a
  // blank space, never a competing session surface).
  if (children !== undefined) {
    if (ownerReady) {
      // The host/provider layer sits above the children; the custom
      // boundary re-renders the children (with a degraded surface) if the
      // provider layer ever crashes — loop-safe because that crash
      // originates above the children's own inner boundary.
      // NOTE: a mid-session phase transition (ready → auth-error → …)
      // re-renders the children in a DIFFERENT tree position, which
      // remounts the console — intended, not an O01/O02 violation: a
      // chat invalidation is a session-level transition and the screens
      // fail closed and re-read through their own fences, matching the
      // existing session-key remount discipline.
      //
      // #373 cutover (ADR-014 Rev 1): ONE InvestigationChatHostProvider at
      // the app root — the panel seat mounts inside the investigation
      // workspace (via ChatSurfacePanelSeat) and the single popover is
      // provider-internal, persisting over every console screen. The key
      // is the #373 lifecycle binding the host's fence names: a
      // principal/session change remounts the provider, starting a clean
      // surface after a sign-out.
      return (
        <ConfigContext.Provider value={config}>
          <AuthContext.Provider value={{ provider: authProvider, user, isLoading: false, error: null, lifecycle: lifecycle ?? undefined }}>
            <ChatOwnerBoundary resetKey={lifecycleResetKey} fallbackChildren={children}>
              <ChatSurfaceContext.Provider value={hostSurface}>
                <InvestigationRouteBridgeProvider bridge={bridge}>
                  <InvestigationChatHostProvider
                    key={`${user!.principalKey}\u0000${user!.authSession}`}
                    scope={historyScope}
                    presenter={chatContainerPresenter}
                    mountedRouteSessionId={mountedRoute}
                    onNavigateToInvestigation={navigateToInvestigation}
                    pendingWorkspaceOpen={pendingWorkspaceOpen}
                    onConsumeWorkspaceOpen={consumeWorkspaceOpen}
                    onResetWorkspaceOpen={resetWorkspaceOpen}
                  >
                    {children}
                  </InvestigationChatHostProvider>
                </InvestigationRouteBridgeProvider>
              </ChatSurfaceContext.Provider>
            </ChatOwnerBoundary>
          </AuthContext.Provider>
        </ConfigContext.Provider>
      );
    }
    return (
      <ChatSurfaceContext.Provider value={hostSurface}>
        {children}
      </ChatSurfaceContext.Provider>
    );
  }

  // Children-less composition: today's exact behavior, with the four
  // phase surfaces extracted verbatim into ChatSurface (same DOM, same
  // copy) and the same owner-boundary protection. A ready-but-not-bound
  // transient renders the loading surface, same as before.
  if (phase === "loading" || (phase === "ready" && !ownerReady)) {
    return <ChatSurface phase="loading" />;
  }

  if (phase === "auth-error") {
    return <ChatSurface phase="auth-error" error={authError} onRetry={retryAuth} />;
  }

  if (phase === "access-denied") {
    return <ChatSurface phase="access-denied" />;
  }

  if (phase === "access-error") {
    return <ChatSurface phase="access-error" />;
  }

  // Children-less composition: the standalone single-investigation page is
  // RETIRED (ADR-014 Rev 1: the investigation panel + popover are the
  // console's chat surface in the same unreleased product — one surface,
  // no dual mode, no flag). The host provider renders with no console
  // children beneath it — the popover is the only visible surface; the
  // phase surfaces above are unchanged.
  return (
    <ConfigContext.Provider value={config}>
      <AuthContext.Provider value={{ provider: authProvider, user, isLoading: false, error: null, lifecycle: lifecycle ?? undefined }}>
        <ChatOwnerBoundary resetKey={lifecycleResetKey}>
          <ChatSurfaceContext.Provider value={hostSurface}>
            <InvestigationChatHostProvider
              key={`${user!.principalKey}\u0000${user!.authSession}`}
              scope={historyScope}
              presenter={chatContainerPresenter}
              mountedRouteSessionId={mountedRoute}
              onNavigateToInvestigation={navigateToInvestigation}
              pendingWorkspaceOpen={pendingWorkspaceOpen}
              onConsumeWorkspaceOpen={consumeWorkspaceOpen}
              onResetWorkspaceOpen={resetWorkspaceOpen}
            />
          </ChatSurfaceContext.Provider>
        </ChatOwnerBoundary>
      </AuthContext.Provider>
    </ConfigContext.Provider>
  );
}
