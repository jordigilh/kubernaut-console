import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApprovalDecisionConfirmation } from "../components/ApprovalDecisionConfirmation";
import { ApprovalConfidencePanel } from "../components/ApprovalConfidencePanel";
import { ApprovalReadStatePanel } from "../components/ApprovalReadState";
import {
  formatApprovalTimestamp,
  formatNotSupplied,
  formatTarget,
  formatUnknown,
  type ApprovalActor,
  type ApprovalDataState,
  type ApprovalDecision,
  type ApprovalDecisionReceipt,
  type ApprovalDecisionResult,
  type ApprovalDecisionSnapshot,
  type ApprovalReadState,
  type ApprovalRelatedEvidence,
  type ApprovalReview,
  type ApprovalReviewAdapter,
} from "../lib/approval-review";

interface Props {
  adapter: ApprovalReviewAdapter;
  requestId: string;
  reviewer: ApprovalActor;
  onBack: () => void;
}

type SubmissionState = "idle" | "submitting" | "reconciling" | "accepted" | "error";

type DecisionFailureStatus = Exclude<ApprovalDecisionResult["status"], "accepted">;

interface DecisionOutcome {
  status: DecisionFailureStatus;
  message: string;
}

interface ScopeToken {
  adapter: ApprovalReviewAdapter;
  requestId: string;
  reviewerKey: string;
  generation: object;
}

interface ReviewScopeToken extends ScopeToken {
  reviewFingerprint: string;
}

interface PendingConfirmation {
  decision: ApprovalDecision;
  snapshot: ApprovalDecisionSnapshot;
  scope: ReviewScopeToken;
}

function isDataState(state: ApprovalReadState<ApprovalReview>): state is ApprovalDataState<ApprovalReview> {
  return state.status === "ready" || state.status === "partial" || state.status === "stale";
}

function decisionLabel(status: ApprovalReview["decision"]["status"]): string {
  switch (status) {
    case "approved":
      return "Approved";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    case "decided-elsewhere":
      return "Decided elsewhere";
    default:
      return "Pending";
  }
}

/** Identity is the trusted principal only; a display name is never identity proof. */
function reviewerScopeKey(reviewer: ApprovalActor): string {
  return reviewer.principal ?? "";
}

function sameScope(left: ScopeToken, right: ScopeToken): boolean {
  return left.generation === right.generation;
}

function reviewFingerprint(review: ApprovalReview): string {
  return [
    review.id,
    review.uid ?? "",
    review.source.clusterId ?? "",
    review.source.environment ?? "",
    review.target.kind ?? "",
    review.target.name ?? "",
    review.target.namespace ?? "",
    // The server binding changes when the reviewed instance or spec changes
    // (including a delete/recreate of the same name), so a pending
    // confirmation must not survive a different token.
    review.reviewToken ?? "",
    review.reviewedContentVersion,
  ].join("\u0000");
}

/**
 * Which reviewed-content binding the adapter's contract actually enforces.
 * Live (kubernaut#2760): the server-issued `reviewToken`, without which the
 * decision write cannot be bound. Fixture: its recorded
 * `reviewedContentVersion`, unchanged.
 */
function hasDecisionBinding(review: ApprovalReview, source: "fixture" | "live"): boolean {
  if (source === "live") return Boolean(review.reviewToken?.trim());
  return Boolean(review.reviewedContentVersion.trim());
}

function receiptMatchesSnapshot(receipt: ApprovalDecisionReceipt, snapshot: ApprovalDecisionSnapshot): boolean {
  if (receipt.requestId !== snapshot.requestId) return false;
  // The live name-based contract has no UID: null matches null and a fixture
  // UID must match exactly.
  if (snapshot.requestUid !== null && receipt.requestUid !== null) return receipt.requestUid === snapshot.requestUid;
  return true;
}

function hasReviewerIdentity(reviewer: ApprovalActor): boolean {
  return Boolean(reviewer.principal?.trim());
}

function hasExactWorkflow(review: ApprovalReview): boolean {
  return Boolean(review.workflow?.id.trim() && review.workflow.version.trim());
}

function hasOpenDeadline(deadline: string | null, now: number): boolean {
  if (!deadline) return false;
  const deadlineTime = Date.parse(deadline);
  return Number.isFinite(deadlineTime) && Number.isFinite(now) && deadlineTime > now;
}

function adapterNow(adapter: ApprovalReviewAdapter): number {
  return adapter.now?.() ?? Date.now();
}

function isDecisionEligible(
  state: ApprovalReadState<ApprovalReview>,
  requestId: string,
  reviewer: ApprovalActor,
  now: number,
  source: "fixture" | "live",
): boolean {
  if (state.status !== "ready") return false;
  // Server-authoritative expiry always blocks. A supplied deadline must also
  // parse and be open per the client clock; a RAR with no configured
  // deadline stays decidable (the server enforces its own deadline).
  if (state.data.expired) return false;
  if (state.data.deadline !== null && !hasOpenDeadline(state.data.deadline, now)) return false;
  return (
    state.data.id === requestId &&
    state.data.decision.status === "pending" &&
    hasReviewerIdentity(reviewer) &&
    hasExactWorkflow(state.data) &&
    hasDecisionBinding(state.data, source)
  );
}

function decisionOutcomeLabel(status: DecisionFailureStatus): string {
  switch (status) {
    case "unknown":
      return "Decision outcome unknown";
    case "unknown-blocked":
      return "Decision outcome unresolved";
    case "stale":
      return "Decision rejected as stale";
    case "forbidden":
      return "Decision not authorized";
    case "authentication-required":
      return "Sign-in required";
    case "expired":
      return "Decision expired";
    case "conflict":
      return "Decision conflict";
  }
}

interface DeadlineGuard {
  message: string;
  severity: "alert" | "note";
}

/** Live deadline guard matrix: every disagreement blocks; only agreement is silent. */
function deadlineGuards(review: ApprovalReview, now: number): DeadlineGuard[] {
  const guards: DeadlineGuard[] = [];
  if (review.expired) {
    guards.push({ message: "The server marks this approval as expired.", severity: "alert" });
    if (hasOpenDeadline(review.deadline, now)) {
      guards.push({ message: "The recorded deadline is still in the future, but the server's expiry flag is authoritative.", severity: "alert" });
    }
    return guards;
  }
  if (review.deadline === null) {
    guards.push({ message: "No deadline recorded; the server enforces its own deadline.", severity: "note" });
    return guards;
  }
  const deadlineTime = Date.parse(review.deadline);
  if (!Number.isFinite(deadlineTime)) {
    guards.push({ message: "The recorded approval deadline is invalid.", severity: "alert" });
  } else if (deadlineTime <= now) {
    guards.push({ message: "The recorded approval deadline has passed.", severity: "alert" });
  }
  return guards;
}

function getDecisionGuardMessages(
  state: ApprovalReadState<ApprovalReview>,
  requestId: string,
  reviewer: ApprovalActor,
  now: number,
  source: "fixture" | "live",
): { alerts: string[]; notes: string[] } {
  if (!isDataState(state)) return { alerts: [], notes: [] };
  const alerts: string[] = [];
  const notes: string[] = [];
  if (state.status !== "ready") alerts.push("The current review read is not fresh enough for a decision.");
  if (state.data.id !== requestId) alerts.push("The current read does not match this request.");
  if (!hasReviewerIdentity(reviewer)) alerts.push("An authenticated reviewer identity is required before deciding.");
  if (state.status === "partial" && state.missingFields.includes("workflowConfidence")) {
    alerts.push("Workflow-selection confidence is missing from this read.");
  }
  if (!hasExactWorkflow(state.data)) alerts.push("Exact workflow ID and version are unknown.");
  for (const guard of deadlineGuards(state.data, now)) {
    (guard.severity === "alert" ? alerts : notes).push(guard.message);
  }
  if (!hasDecisionBinding(state.data, source)) {
    alerts.push(
      source === "live"
        ? "The reviewed-content binding is missing from this read. Re-read the request before deciding."
        : "The reviewed content version is unknown.",
    );
  }
  return { alerts, notes };
}

export function ApprovalReviewPage({ adapter, requestId, reviewer, onBack }: Props) {
  const isLive = adapter.source === "live";
  const reviewerKey = reviewerScopeKey(reviewer);
  const scope = useMemo<ScopeToken>(() => ({ adapter, requestId, reviewerKey, generation: {} }), [adapter, requestId, reviewerKey]);
  const scopeRef = useRef<ScopeToken | null>(scope);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [scope]);
  const reviewerRef = useRef(reviewer);
  useLayoutEffect(() => {
    reviewerRef.current = reviewer;
  }, [reviewer]);

  const [readState, setReadState] = useState<ApprovalReadState<ApprovalReview>>({ status: "loading" });
  const readStateRef = useRef(readState);
  useLayoutEffect(() => {
    readStateRef.current = readState;
  }, [readState]);
  const [loadedScope, setLoadedScope] = useState<ScopeToken | null>(null);
  const [reason, setReason] = useState("");
  const [reasonScope, setReasonScope] = useState<ScopeToken | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const [submissionState, setSubmissionState] = useState<SubmissionState>("idle");
  const submissionLock = useRef<ScopeToken | null>(null);
  useLayoutEffect(() => {
    if (submissionState !== "submitting" || (submissionLock.current && !sameScope(submissionLock.current, scope))) submissionLock.current = null;
  }, [scope, submissionState]);
  const [decisionGate, setDecisionGate] = useState<"blocked" | "ready">("blocked");
  const [decisionOutcome, setDecisionOutcome] = useState<DecisionOutcome | null>(null);
  const [rereadStatus, setRereadStatus] = useState<"pending" | "succeeded" | "failed" | null>(null);
  const [evidenceRetrying, setEvidenceRetrying] = useState(false);

  const scopedReadState: ApprovalReadState<ApprovalReview> =
    loadedScope && sameScope(loadedScope, scope) ? readState : { status: "loading" };
  const currentReason = reasonScope && sameScope(reasonScope, scope) ? reason : "";
  const currentReviewFingerprint = isDataState(scopedReadState) ? reviewFingerprint(scopedReadState.data) : null;
  const visiblePendingConfirmation = pendingConfirmation &&
    sameScope(pendingConfirmation.scope, scope) &&
    pendingConfirmation.scope.reviewFingerprint === currentReviewFingerprint
    ? pendingConfirmation
    : null;

  const isCurrentExternalScope = (candidate: ScopeToken): boolean =>
    scopeRef.current !== null && sameScope(scopeRef.current, candidate);

  const isCurrentReviewScope = (candidate: ReviewScopeToken): boolean =>
    isCurrentExternalScope(candidate) &&
    isDataState(readStateRef.current) &&
    reviewFingerprint(readStateRef.current.data) === candidate.reviewFingerprint;

  useEffect(() => {
    const readScope = scope;
    let active = true;
    const loading: ApprovalReadState<ApprovalReview> = { status: "loading" };
    readStateRef.current = loading;
    setReason("");
    setReasonScope(null);
    setReasonError(null);
    setPendingConfirmation(null);
    setSubmissionState("idle");
    setDecisionGate("blocked");
    setDecisionOutcome(null);
    setRereadStatus(null);
    setEvidenceRetrying(false);
    readScope.adapter.read(readScope.requestId).then((next) => {
      if (!active || !isCurrentExternalScope(readScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(readScope);
      setDecisionGate(isDecisionEligible(next, readScope.requestId, reviewerRef.current, adapterNow(readScope.adapter), readScope.adapter.source) ? "ready" : "blocked");
    }).catch(() => {
      const next: ApprovalReadState<ApprovalReview> = {
        status: "unavailable",
        message: `The current ${readScope.adapter.source} review could not be read.`,
      };
      if (!active || !isCurrentExternalScope(readScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(readScope);
      setDecisionGate("blocked");
    });
    return () => {
      active = false;
    };
  }, [scope]);

  const rereadCurrentReview = async () => {
    if (submissionState === "reconciling") return;
    const readScope = scope;
    setSubmissionState("reconciling");
    setDecisionGate("blocked");
    const loading: ApprovalReadState<ApprovalReview> = { status: "loading" };
    readStateRef.current = loading;
    setReadState(loading);
    setLoadedScope(readScope);

    try {
      const next = await readScope.adapter.read(readScope.requestId);
      if (!isCurrentExternalScope(readScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(readScope);
      setDecisionGate(isDecisionEligible(next, readScope.requestId, reviewer, adapterNow(readScope.adapter), readScope.adapter.source) ? "ready" : "blocked");
      setSubmissionState("error");
    } catch {
      const next: ApprovalReadState<ApprovalReview> = {
        status: "unavailable",
        message: `The current ${readScope.adapter.source} review could not be re-read.`,
      };
      if (!isCurrentExternalScope(readScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(readScope);
      setSubmissionState("error");
    }
  };

  const reconcileDecision = async (
    outcome: DecisionOutcome,
    decisionScope: ReviewScopeToken,
  ) => {
    setDecisionOutcome(outcome);
    setPendingConfirmation(null);
    setDecisionGate("blocked");
    setSubmissionState("reconciling");
    setRereadStatus("pending");

    try {
      // Reconciliation reread: updates the display and the unresolved-write
      // note only. It never re-enables the decision form; only an explicit
      // user re-read can produce a fresh eligible read.
      const next = await decisionScope.adapter.read(decisionScope.requestId);
      if (!isCurrentExternalScope(decisionScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(decisionScope);
      setDecisionGate("blocked");
      setRereadStatus(isDataState(next) ? "succeeded" : "failed");
      setSubmissionState("error");
    } catch {
      const next: ApprovalReadState<ApprovalReview> = {
        status: "unavailable",
        message: `The current ${decisionScope.adapter.source} review could not be re-read after the decision outcome.`,
      };
      if (!isCurrentExternalScope(decisionScope)) return;
      readStateRef.current = next;
      setReadState(next);
      setLoadedScope(decisionScope);
      setRereadStatus("failed");
      setSubmissionState("error");
    }
  };

  const currentReviewState = scopedReadState;
  const review = isDataState(currentReviewState) ? currentReviewState.data : null;
  const isPending = review?.decision.status === "pending";
  const now = adapterNow(adapter);
  const guardBundles = isPending ? getDecisionGuardMessages(currentReviewState, requestId, reviewer, now, adapter.source) : { alerts: [], notes: [] };
  const canDecide = Boolean(
    review &&
      isDecisionEligible(currentReviewState, requestId, reviewer, now, adapter.source) &&
      decisionGate === "ready" &&
      submissionState !== "submitting" &&
      submissionState !== "reconciling",
  );

  const selectDecision = (decision: ApprovalDecision) => {
    if (!canDecide || !review) return;
    if (!currentReason.trim()) {
      setReasonError("Enter a neutral reason before choosing Approve or Reject.");
      return;
    }
    setReasonError(null);
    setDecisionOutcome(null);
    const decisionScope: ReviewScopeToken = {
      ...scope,
      reviewFingerprint: reviewFingerprint(review),
    };
    const observedAt = currentReviewState.status === "ready" || currentReviewState.status === "partial" || currentReviewState.status === "stale"
      ? currentReviewState.observedAt
      : new Date(now).toISOString();
    setPendingConfirmation({
      decision,
      scope: decisionScope,
      snapshot: Object.freeze({
        requestId: review.id,
        requestUid: review.uid,
        target: Object.freeze({ ...review.target }),
        source: Object.freeze({ ...review.source }),
        deadline: review.deadline,
        reviewer: Object.freeze({ ...reviewer }),
        reason: currentReason.trim(),
        reviewedContentVersion: review.reviewedContentVersion,
        // Frozen binding: the confirm step forwards exactly the token of the
        // read the reviewer saw, never a freshly derived or re-read one.
        reviewToken: review.reviewToken,
        observedAt,
      }),
    });
  };

  const confirmDecision = async () => {
    if (!visiblePendingConfirmation || submissionLock.current || submissionState === "submitting" || submissionState === "reconciling") return;
    const { decision, snapshot, scope: decisionScope } = visiblePendingConfirmation;
    if (!isCurrentReviewScope(decisionScope) || !isDecisionEligible(readStateRef.current, decisionScope.requestId, reviewerRef.current, adapterNow(decisionScope.adapter), decisionScope.adapter.source)) {
      setPendingConfirmation(null);
      setDecisionGate("blocked");
      return;
    }
    submissionLock.current = decisionScope;
    setSubmissionState("submitting");
    let result: ApprovalDecisionResult;
    try {
      result = await decisionScope.adapter.decide({
        requestId: snapshot.requestId,
        requestUid: snapshot.requestUid,
        decision,
        reason: snapshot.reason,
        reviewedContentVersion: snapshot.reviewedContentVersion,
        reviewToken: snapshot.reviewToken,
        reviewer: snapshot.reviewer,
      });
    } catch {
      result = { status: "unknown", message: `The ${decisionScope.adapter.source} decision outcome is unknown.` };
    }
    if (!isCurrentReviewScope(decisionScope)) return;
    if (result.status === "accepted" && !receiptMatchesSnapshot(result.receipt, snapshot)) {
      await reconcileDecision(
        { status: "unknown", message: "The decision receipt did not match the reviewed request." },
        decisionScope,
      );
      return;
    }
    if (result.status !== "accepted") {
      await reconcileDecision({ status: result.status, message: result.message }, decisionScope);
      return;
    }

    const current = readStateRef.current;
    if (!isDataState(current) || reviewFingerprint(current.data) !== decisionScope.reviewFingerprint) return;
    const receipt = result.receipt;
    // Live receipts never synthesize a browser-side actor: attribution is the
    // server record. Fixture receipts keep the recorded fixture actor.
    const next: ApprovalReadState<ApprovalReview> = {
      ...current,
      data: {
        ...current.data,
        reviewer: receipt.source === "fixture" ? receipt.actor : snapshot.reviewer,
        decision: {
          status: receipt.decision === "Approved" ? "approved" : "rejected",
          decision: receipt.decision,
          actor: receipt.source === "fixture"
            ? receipt.actor
            : receipt.decidedBy !== null || receipt.decidedAt !== null
              ? { displayName: receipt.decidedBy, principal: null, role: "reviewer" }
              : null,
          reason: receipt.source === "fixture" ? receipt.reason : null,
          decidedAt: receipt.decidedAt,
        },
      },
    };
    readStateRef.current = next;
    setReadState(next);
    setLoadedScope(decisionScope);
    setDecisionGate("blocked");
    setDecisionOutcome(null);
    setPendingConfirmation(null);
    setSubmissionState("accepted");
  };

  const retryEvidence = async () => {
    if (evidenceRetrying || !review) return;
    const evidenceScope: ReviewScopeToken = { ...scope, reviewFingerprint: reviewFingerprint(review) };
    if (!isCurrentReviewScope(evidenceScope)) return;
    setEvidenceRetrying(true);
    setReadState((current) => {
      if (!isDataState(current) || reviewFingerprint(current.data) !== evidenceScope.reviewFingerprint) return current;
      const next = { ...current, data: { ...current.data, relatedEvidence: { status: "loading" } as const } };
      readStateRef.current = next;
      return next;
    });
    try {
      const nextEvidence = await evidenceScope.adapter.retryEvidence(evidenceScope.requestId);
      if (!isCurrentReviewScope(evidenceScope)) return;
      const current = readStateRef.current;
      if (!isDataState(current) || reviewFingerprint(current.data) !== evidenceScope.reviewFingerprint) return;
      const next: ApprovalReadState<ApprovalReview> = {
        ...current,
        data: { ...current.data, relatedEvidence: nextEvidence },
      };
      readStateRef.current = next;
      setReadState(next);
    } finally {
      if (isCurrentExternalScope(evidenceScope)) setEvidenceRetrying(false);
    }
  };

  if (!isDataState(currentReviewState)) {
    return (
      <section aria-labelledby="approval-review-heading">
        <button type="button" onClick={onBack}>← Back to Approvals</button>
        <h1 id="approval-review-heading">Review remediation</h1>
        {decisionOutcome && (
          <DecisionOutcomePanel outcome={decisionOutcome} isLive={isLive} rereadStatus={rereadStatus} onReread={rereadCurrentReview} reading={submissionState === "reconciling"} />
        )}
        <ApprovalReadStatePanel state={currentReviewState} label={`approval request ${requestId}`} onRetry={rereadCurrentReview} />
      </section>
    );
  }

  if (!review) return null;

  return (
    <section aria-labelledby="approval-review-heading">
      <button type="button" className="kn-approval-back" onClick={onBack}>← Back to Approvals</button>
      <div className="kn-approval-page-heading">
        <div>
          <h1 id="approval-review-heading">Review remediation</h1>
          <p>{review.id} · Submitted by {isLive ? formatNotSupplied(review.submitter?.displayName) : formatUnknown(review.submitter?.displayName)}</p>
        </div>
        <span className="kn-approval-badge" data-status={review.decision.status}>{decisionLabel(review.decision.status)}</span>
      </div>

      <ApprovalReadStatePanel state={currentReviewState} label="RAR review">
        <dl className="kn-approval-ledger" aria-label="Recorded request ledger">
          <div><dt>Request</dt><dd>{review.id}</dd></div>
          <div><dt>Request namespace</dt><dd>{isLive ? formatNotSupplied(review.requestNamespace) : formatUnknown(review.requestNamespace)}</dd></div>
          {!isLive && <div><dt>RAR UID</dt><dd>{formatUnknown(review.uid)}</dd></div>}
          <div><dt>Parent request</dt><dd>{isLive ? formatNotSupplied(review.parentRequestId) : formatUnknown(review.parentRequestId)}</dd></div>
          <div><dt>Recorded target</dt><dd>{isLive ? formatNotSupplied(review.target.kind && review.target.name ? formatTarget(review.target) : null) : formatTarget(review.target)}</dd></div>
          <div><dt>Namespace</dt><dd>{isLive ? formatNotSupplied(review.target.namespace) : formatUnknown(review.target.namespace)}</dd></div>
          <div><dt>Source cluster</dt><dd>{isLive ? formatNotSupplied(review.source.clusterId) : formatUnknown(review.source.clusterId)}</dd></div>
          <div><dt>Environment</dt><dd>{isLive ? formatNotSupplied(review.source.environment) : formatUnknown(review.source.environment)}</dd></div>
          <div><dt>Approval deadline</dt><dd>{formatApprovalTimestamp(review.deadline)}</dd></div>
          <div><dt>Submitted by</dt><dd>{isLive ? formatNotSupplied(review.submitter?.displayName) : formatUnknown(review.submitter?.displayName)}</dd></div>
          <div><dt>Current reviewer</dt><dd>{review.reviewer?.displayName ?? reviewer.displayName ?? "Not supplied by this read"}</dd></div>
        </dl>

        {decisionOutcome && (
          <DecisionOutcomePanel outcome={decisionOutcome} isLive={isLive} rereadStatus={rereadStatus} onReread={rereadCurrentReview} reading={submissionState === "reconciling"} />
        )}

        <div className="kn-approval-review-grid">
          <div>
            <section className="kn-approval-panel" aria-labelledby="review-decide-heading">
              <h2 id="review-decide-heading">Review and decide</h2>
              <p data-testid="kn-approval-rationale">{review.approvalRationale ?? "Approval rationale: Unknown"}</p>
              <p>{review.investigationSummary ?? "Investigation summary: Unknown"}</p>

              <ApprovalConfidencePanel
                breakdown={{
                  workflowConfidence: review.workflowConfidence,
                  rcaConfidence:
                    currentReviewState.status === "partial" && currentReviewState.missingFields.includes("rcaConfidence")
                      ? null
                      : review.rcaConfidence,
                  level: review.confidenceLevel,
                }}
                workflowConfidenceMissing={
                  currentReviewState.status === "partial" &&
                  currentReviewState.missingFields.includes("workflowConfidence")
                }
              />

              <section aria-labelledby="workflow-heading">
                <h3 id="workflow-heading">Proposed workflow · read only</h3>
                {review.workflow ? (
                  <>
                    <dl className="kn-approval-ledger">
                      <div><dt>Workflow ID</dt><dd>{review.workflow.id}</dd></div>
                      <div><dt>Workflow version</dt><dd>{review.workflow.version}</dd></div>
                      <div><dt>Name</dt><dd>{review.workflow.displayName ?? "Not supplied by this read"}</dd></div>
                    </dl>
                    {review.workflow.parameters !== null ? (
                      <dl className="kn-approval-ledger kn-approval-parameter-ledger" aria-label="Recorded workflow parameters">
                        {Object.entries(review.workflow.parameters).length > 0 ? Object.entries(review.workflow.parameters).map(([name, value]) => (
                          <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
                        )) : <div><dt>Values</dt><dd>None recorded</dd></div>}
                      </dl>
                    ) : (
                      <p className="kn-approval-muted">Exact parameter values are not supplied by this read.</p>
                    )}
                  </>
                ) : (
                  <p>Exact workflow ID and version are unknown. No latest or by-name substitute is used.</p>
                )}
                {review.workflow?.rationale && <p>{review.workflow.rationale}</p>}
              </section>

              {isPending ? (
                <div className="kn-approval-decision-form">
                  <label>
                    Decision reason
                    <textarea
                      aria-label="Decision reason"
                      value={currentReason}
                      onChange={(event) => {
                        setReason(event.target.value);
                        setReasonScope(scope);
                        if (reasonError) setReasonError(null);
                      }}
                      required
                      rows={4}
                      placeholder="Explain the decision without assuming Approve or Reject."
                      disabled={submissionState === "submitting" || submissionState === "reconciling"}
                    />
                  </label>
                  {reasonError && <p className="kn-approval-error" role="alert">{reasonError}</p>}
                  {guardBundles.alerts.length > 0 && (
                    <ul className="kn-approval-error kn-approval-guard-list" role="alert">
                      {guardBundles.alerts.map((message) => <li key={message}>{message}</li>)}
                    </ul>
                  )}
                  {guardBundles.notes.length > 0 && (
                    <p className="kn-approval-muted" role="note">{guardBundles.notes.join(" ")}</p>
                  )}
                  {isLive && !hasDecisionBinding(review, "live") && (
                    // kubernaut#2760: a live read without the reviewed-content
                    // binding blocks the decision actions; the only way
                    // forward is a re-read, so offer it here instead of a
                    // dead-end guard alert.
                    <div className="kn-approval-actions">
                      <button type="button" onClick={rereadCurrentReview} disabled={submissionState === "submitting" || submissionState === "reconciling"}>
                        Re-read current review
                      </button>
                    </div>
                  )}
                  <div className="kn-approval-actions">
                    <button type="button" className="kn-approval-approve" onClick={() => selectDecision("Approved")} disabled={!canDecide}>Approve</button>
                    <button type="button" className="kn-approval-reject" onClick={() => selectDecision("Rejected")} disabled={!canDecide}>Reject</button>
                  </div>
                  {submissionState === "submitting" && <p role="status">{isLive ? "Recording decision…" : "Recording fixture decision…"}</p>}
                  {submissionState === "reconciling" && <p role="status">{isLive ? "Re-reading the current review…" : "Re-reading the current fixture review…"}</p>}
                </div>
              ) : (
                <div className="kn-approval-decision-result" role="status">
                  <strong>{decisionLabel(review.decision.status)}</strong>
                  <p>{decisionLabel(review.decision.status)} by {isLive ? (review.decision.actor?.displayName ?? "an unattributed server record") : formatUnknown(review.decision.actor?.displayName)}</p>
                  <p>{isLive ? (review.decision.reason ?? "Reason not returned by the read") : (review.decision.reason ?? "Reason unknown")}</p>
                  <p className="kn-approval-muted">Resolved at {formatApprovalTimestamp(review.decision.decidedAt)}</p>
                </div>
              )}
            </section>
          </div>

          <aside className="kn-approval-panel" aria-labelledby="related-evidence-heading">
            <h2 id="related-evidence-heading">Related recorded evidence</h2>
            <EvidenceState state={review.relatedEvidence} onRetry={retryEvidence} retrying={evidenceRetrying} />
          </aside>
        </div>
      </ApprovalReadStatePanel>

      {visiblePendingConfirmation && (
        <ApprovalDecisionConfirmation
          decision={visiblePendingConfirmation.decision}
          snapshot={visiblePendingConfirmation.snapshot}
          isLive={isLive}
          isSubmitting={submissionState === "submitting" || submissionState === "reconciling"}
          onCancel={() => setPendingConfirmation(null)}
          onConfirm={confirmDecision}
        />
      )}
    </section>
  );
}

function DecisionOutcomePanel({
  outcome,
  isLive,
  rereadStatus,
  onReread,
  reading,
}: {
  outcome: DecisionOutcome;
  isLive: boolean;
  rereadStatus: "pending" | "succeeded" | "failed" | null;
  onReread: () => void;
  reading: boolean;
}) {
  return (
    <div className="kn-approval-error kn-approval-decision-outcome" data-testid="approval-decision-outcome" data-outcome={outcome.status} role="alert">
      <strong>{decisionOutcomeLabel(outcome.status)}</strong>
      <p>{outcome.message}</p>
      <p>
        {isLive
          ? rereadStatus === "succeeded"
            ? "The authoritative request was re-read in the same trusted scope. No decision retry was sent automatically; a new decision requires a fresh eligible read."
            : rereadStatus === "pending"
              ? "Re-reading the authoritative request in the same trusted scope…"
              : "The authoritative request could not be re-read; the outcome remains unresolved. Re-read to reconcile — no decision retry was sent automatically."
          : "The current fixture review was re-read. No decision retry was sent automatically; the fixture result is not an authoritative backend outcome."}
      </p>
      <button type="button" onClick={onReread} disabled={reading}>
        {reading ? "Re-reading current review…" : "Re-read current review"}
      </button>
    </div>
  );
}

interface EvidenceProps {
  state: ApprovalReadState<ApprovalRelatedEvidence>;
  onRetry: () => void;
  retrying: boolean;
}

function EvidenceState({ state, onRetry, retrying }: EvidenceProps) {
  if (state.status === "loading") return <p role="status">Loading related evidence…</p>;
  if (state.status === "unavailable" || state.status === "forbidden" || state.status === "missing" || state.status === "fenced") {
    const title = state.status === "forbidden"
      ? "Related evidence is not authorized"
      : state.status === "missing"
        ? "Related evidence is missing"
        : state.status === "fenced"
          ? state.reason === "transport" ? "Related evidence was fenced by a transport limit" : "Related evidence is fenced until the session is re-verified"
          : "Related evidence is unavailable";
    return (
      <div className="kn-approval-evidence-warning" role="status">
        <strong>{title}</strong>
        <p>{"message" in state ? state.message : ""}</p>
        {state.status === "fenced" && state.previous !== undefined && <ParentEvidenceDetail evidence={state.previous} />}
        <p>Approve and Reject remain available when the RAR is readable, authorized and pending.</p>
        <button type="button" onClick={onRetry} disabled={retrying}>
          {retrying ? "Retrying related evidence…" : state.status === "fenced" ? "Re-verify and retry related evidence" : "Retry related evidence"}
        </button>
      </div>
    );
  }
  if (state.status === "empty") return <p role="status">No related evidence was returned. This does not disable either decision.</p>;
  return (
    <>
      {state.status === "partial" && (
        <p role="status">{state.message ?? `Evidence is partial. Missing fields: ${state.missingFields.join(", ")}.`}</p>
      )}
      {state.status === "stale" && <p role="status">Evidence is stale. It was observed at {state.observedAt}.</p>}
      {state.data.kind === "parent-evidence" ? (
        <ParentEvidenceDetail evidence={state.data} />
      ) : (
        <ul>
          {state.data.data.map((item, index) => (
            <li key={item.id ?? `evidence-${index}`} data-testid={`approval-evidence-${item.id ?? index}`}>
              <strong>{item.category}</strong>: {item.summary}
              <small> · {formatApprovalTimestamp(item.occurredAt)} · {item.actor?.displayName ?? "Actor unknown"}{item.redacted ? " · Redacted" : ""}</small>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ParentEvidenceDetail({ evidence }: { evidence: ApprovalRelatedEvidence }) {
  if (evidence.kind !== "parent-evidence" || !evidence.projection) {
    return <p role="status">The server-resolved parent projection is not available.</p>;
  }
  const projection = evidence.projection;
  return (
    <dl className="kn-approval-ledger" aria-label="Server-resolved parent evidence" data-testid="approval-parent-evidence">
      <div><dt>Parent request</dt><dd>{projection.parentRequestId ? formatTarget({ kind: "RemediationRequest", name: projection.parentRequestId, namespace: null }) : "Not supplied by this read"}</dd></div>
      <div><dt>Parent phase</dt><dd>{projection.overallPhase ?? "Not supplied by this read"}</dd></div>
      <div><dt>Recorded target</dt><dd>{projection.target.kind && projection.target.name ? formatTarget(projection.target) : "Not supplied by this read"}</dd></div>
      <div><dt>Target namespace</dt><dd>{projection.target.namespace ?? "Not supplied by this read"}</dd></div>
      <div><dt>Source cluster</dt><dd>{projection.source.clusterId ?? "Not supplied by this read"}</dd></div>
      <div><dt>Signal source</dt><dd>{projection.source.environment ?? "Not supplied by this read"}</dd></div>
      <div><dt>Approval required by</dt><dd>{formatApprovalTimestamp(projection.approvalRequiredBy)}</dd></div>
      <div><dt>Recorded decision</dt><dd>{projection.decision ?? "Pending"}</dd></div>
      <div><dt>Decided by</dt><dd>{projection.decidedBy ?? "Not supplied by this read"}</dd></div>
      <div><dt>Decided at</dt><dd>{formatApprovalTimestamp(projection.decidedAt)}</dd></div>
    </dl>
  );
}
