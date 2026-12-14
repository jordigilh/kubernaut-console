// Approval review model: fixture adapter (#163 pre-slice) and the shared
// types the live name-based RAR adapter (approval-live.ts) implements.
//
// The live contract (kubernaut PR #2589) is name-based: the RAR name is the
// canonical identity, no reviewer-facing UID exists, and the server enforces
// pending/deadline/permission checks on the conditional decision write. The
// browser never asserts decision attribution: the wire `decided_by` is a
// deployment-variable server derivation (CEL mapping / preferred_username /
// sub), never this console's principal key.

export type ApprovalDecision = "Approved" | "Rejected";

export type ApprovalLifecycleStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "decided-elsewhere";

export type ApprovalReadState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T; observedAt: string }
  | { status: "empty"; observedAt: string }
  | { status: "partial"; data: T; missingFields: readonly string[]; observedAt: string; message?: string }
  | { status: "stale"; data: T; observedAt: string; staleSince: string }
  | { status: "unavailable"; message: string; previous?: T }
  | { status: "fenced"; reason: "transport" | "session"; message: string; previous?: T }
  | { status: "forbidden"; message: string }
  | { status: "missing"; message: string };

export type ApprovalDataState<T> = Extract<
  ApprovalReadState<T>,
  { status: "ready" | "partial" | "stale" }
>;

export interface ApprovalActor {
  /** Display name; null means not supplied. Never identity proof. */
  displayName: string | null;
  /** Trusted principal (fixture: configured; live: host-verified iss+sub). Null = not supplied (e.g. terminal decision without recorded decided_by). */
  principal: string | null;
  role: "initiator" | "reviewer" | "service";
}

export interface ApprovalTarget {
  kind: string | null;
  name: string | null;
  namespace: string | null;
}

export interface ApprovalSource {
  clusterId: string | null;
  environment: string | null;
}

export interface ApprovalWorkflowReference {
  id: string;
  version: string;
  displayName: string | null;
  rationale: string | null;
  parameters: Readonly<Record<string, string>> | null;
}

/**
 * Confidence breakdown per the kubernaut#2586 / PR#2610 approval contract
 * (console #180). Workflow-selection confidence and RCA confidence are
 * distinct values and are never merged or borrowed (BR-KA-016 lineage).
 * All scores are 0–1 fractions supplied by the backend; the browser never
 * computes a score.
 */
export interface ApprovalConfidenceBreakdown {
  /** Required workflow-selection confidence, 0–1. */
  workflowConfidence: number;
  /** Optional RCA confidence, 0–1; null means unknown (the contract omits the field). An explicit 0 stays 0. */
  rcaConfidence: number | null;
  /** Qualitative level of the workflow-selection confidence, when supplied. */
  level: string | null;
}

export interface ApprovalEvidenceItem {
  id: string | null;
  occurredAt: string | null;
  category: string;
  summary: string;
  actor: ApprovalActor | null;
  redacted: boolean;
}

/**
 * Bounded, server-resolved parent projection (live contract). This is the
 * only related-evidence surface that landed upstream: typed, redacted,
 * RAR-scoped, with explicit state and truncation. It is deliberately NOT
 * forced into the item-list shape.
 */
export interface ApprovalParentEvidenceProjection {
  parentRequestId: string | null;
  overallPhase: string | null;
  target: ApprovalTarget;
  source: ApprovalSource;
  approvalRequiredBy: string | null;
  decision: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  expired: boolean | null;
}

export interface ApprovalParentEvidence {
  kind: "parent-evidence";
  state: "complete" | "partial" | "missing" | "unavailable";
  /** Names the fields dropped by server-side truncation (partial state only). */
  missingFields: readonly string[];
  projection: ApprovalParentEvidenceProjection | null;
}

export type ApprovalRelatedEvidence =
  | { kind: "items"; data: readonly ApprovalEvidenceItem[] }
  | ApprovalParentEvidence;

/**
 * One audit event from the typed, paged, RAR-scoped review-evidence read
 * (kubernaut#2761, `kubernaut_list_approval_request_evidence`). Every field
 * is as recorded by the server: null means the read did not supply it, and
 * the browser never infers, joins or asserts attribution client-side
 * (AU-3-adjacent: `actor` is the recorded wire actor, lossy by upstream
 * contract — `human` iff actor_type was "user", else `service`).
 */
export interface ApprovalRarEvidenceEvent {
  id: string | null;
  /** Recorded event version, typed passthrough (no numeric/string coercion). */
  version: string | number | null;
  time: string | null;
  phase: string | null;
  category: string | null;
  type: string | null;
  action: string | null;
  outcome: string | null;
  actor: { kind: "human" | "service" | null; name: string | null } | null;
  actingUser: string | null;
  initiator: string | null;
  reviewer: string | null;
  /** Server-side redaction truncates this field to 512 runes; rendered as recorded. */
  reason: string | null;
  /** Server-side redaction truncates this field to 512 runes; rendered as recorded. */
  policyRef: string | null;
  resource: string | null;
  severity: string | null;
  clusterId: string | null;
  namespace: string | null;
  legalHold: boolean | null;
  retentionDays: number | null;
}

/**
 * A single page of the RAR evidence read (kubernaut#2761 contract v1.0,
 * frozen). A page is never a total: `hasMore` and `nextCursor` carry the
 * honest continuation (`nextCursor = offset + len(events_served)` whenever
 * `hasMore || truncated`, so a byte-trimmed page never skips dropped
 * events), `total` is the server's point-in-time count for this page only,
 * and `truncated` names server-side byte-trimming to the 16 KB output cap —
 * distinct from `hasMore` by contract. Evidence display never gates
 * Approve/Reject.
 */
export interface ApprovalRarEvidencePage {
  kind: "rar-evidence";
  rarName: string | null;
  correlationId: string | null;
  caseId: string | null;
  /** As recorded by the server; null when the read omitted it. */
  completeness: "complete" | "partial" | null;
  truncated: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  /** Point-in-time count for this page; never a client-side total. */
  total: number | null;
  events: readonly ApprovalRarEvidenceEvent[];
}

export interface ApprovalDecisionState {
  status: ApprovalLifecycleStatus;
  decision: ApprovalDecision | null;
  actor: ApprovalActor | null;
  reason: string | null;
  decidedAt: string | null;
}

export interface ApprovalListItem {
  id: string;
  /** The RAR object's own server-injected namespace — canonical identity context, never target scope. */
  namespace: string | null;
  parentRequestId: string | null;
  target: ApprovalTarget;
  source: ApprovalSource;
  submitter: ApprovalActor | null;
  createdAt: string | null;
  deadline: string | null;
  status: ApprovalLifecycleStatus;
  /** Workflow-selection confidence (0–1) as supplied by the list read; null = not supplied. */
  workflowConfidence: number | null;
  /** Optional RCA confidence (0–1); null = not supplied or unknown. */
  rcaConfidence: number | null;
  /** Qualitative level of the workflow-selection confidence, when supplied. */
  confidenceLevel: string | null;
}

export interface ApprovalReview {
  id: string;
  /** The RAR object's own server-injected namespace — canonical identity context, never target scope. */
  requestNamespace: string | null;
  /** Null for the live name-based contract: the RAR name is canonical and no reviewer-facing UID exists. */
  uid: string | null;
  parentRequestId: string | null;
  target: ApprovalTarget;
  source: ApprovalSource;
  submitter: ApprovalActor | null;
  reviewer: ApprovalActor | null;
  createdAt: string | null;
  deadline: string | null;
  /** Server-authoritative expiry flag (live: always present; fixture: derived from the fixture clock). */
  expired: boolean;
  approvalRationale: string | null;
  investigationSummary: string | null;
  workflow: ApprovalWorkflowReference | null;
  /**
   * Required workflow-selection confidence (0–1). A read that does not
   * supply it surfaces as a `partial` read state whose missingFields names
   * "workflowConfidence"; the required type is not loosened.
   */
  workflowConfidence: number;
  /** Optional RCA confidence (0–1); null is the only "unknown". */
  rcaConfidence: number | null;
  /** Qualitative level of the workflow-selection confidence. */
  confidenceLevel: string | null;
  /**
   * Display-only reviewed-content descriptor, never a binding and never sent
   * on the live wire. The live adapter populates it with a browser-local
   * fingerprint so the confirmation ledger can name what was reviewed; the
   * authoritative binding is `reviewToken`.
   */
  reviewedContentVersion: string;
  /**
   * Server-issued reviewed-content binding (`v1:<64 hex>`, kubernaut#2760).
   * Opaque: the browser forwards it verbatim to `kubernaut_approve` and never
   * derives, validates or synthesizes it. Null when this read supplies none
   * (always null for the fixture contract, which binds on
   * `reviewedContentVersion`).
   */
  reviewToken: string | null;
  relatedEvidence: ApprovalReadState<ApprovalRelatedEvidence>;
  decision: ApprovalDecisionState;
}

export interface ApprovalDecisionInput {
  requestId: string;
  /** Fixture binding only; null for the live name-based contract. */
  requestUid: string | null;
  decision: ApprovalDecision;
  reason: string;
  /**
   * Fixture binding: the fixture adapter rejects a decision whose recorded
   * content version differs. Live: display copy only, never sent on the wire
   * (the live binding is `reviewToken`).
   */
  reviewedContentVersion: string;
  /**
   * Live only: the `review_token` returned by `kubernaut_get_approval_request`
   * for exactly this reviewed instance, forwarded verbatim. Null means no
   * binding is in hand, so the live adapter refuses to dispatch the write.
   */
  reviewToken: string | null;
  reviewer: ApprovalActor;
}

export interface ApprovalDecisionSnapshot {
  requestId: string;
  requestUid: string | null;
  target: ApprovalTarget;
  source: ApprovalSource;
  deadline: string | null;
  reviewer: ApprovalActor;
  reason: string;
  reviewedContentVersion: string;
  /** Reviewed-content binding frozen at confirmation time; forwarded verbatim on the live write. */
  reviewToken: string | null;
  /** Read-state observation time frozen at confirmation time. */
  observedAt: string;
}

export interface ApprovalFixtureDecisionReceipt {
  source: "fixture";
  requestId: string;
  requestUid: string | null;
  decision: ApprovalDecision;
  actor: ApprovalActor;
  reason: string;
  decidedAt: string;
}

export interface ApprovalLiveDecisionReceipt {
  source: "live";
  requestId: string;
  requestUid: null;
  decision: ApprovalDecision;
  /** Server-recorded attribution; null when the read does not supply decided_by. Never browser-asserted. */
  decidedBy: string | null;
  decidedAt: string | null;
}

export type ApprovalDecisionReceipt = ApprovalFixtureDecisionReceipt | ApprovalLiveDecisionReceipt;

export type ApprovalDecisionResult =
  | { status: "accepted"; receipt: ApprovalDecisionReceipt }
  | { status: "conflict"; message: string }
  | { status: "expired"; message: string }
  | { status: "stale"; message: string }
  | { status: "forbidden"; message: string }
  | { status: "authentication-required"; message: string }
  | { status: "unknown"; message: string }
  | { status: "unknown-blocked"; message: string };

export interface ApprovalReviewAdapter {
  /** Which contract this adapter speaks; drives copy, filters and guards. */
  source: "fixture" | "live";
  /** Live only: fired on auth-rejection observations so the host can fence the session. */
  onAuthLost?: () => void;
  /** Optional decision clock; adapters without one use the browser clock. */
  now?: () => number;
  list(): Promise<ApprovalReadState<readonly ApprovalListItem[]>>;
  read(requestId: string): Promise<ApprovalReadState<ApprovalReview>>;
  retryEvidence(requestId: string): Promise<ApprovalReadState<ApprovalRelatedEvidence>>;
  /**
   * Live only: the typed, paged, RAR-scoped review-evidence read
   * (kubernaut#2761 `kubernaut_list_approval_request_evidence`). Optional so
   * the surface stays purely additive: adapters without this contract (the
   * fixture preview) render no RAR evidence panel, and the page never gates
   * decisions on it. `cursor` continues a prior page (SI-10: validated
   * client-side before any dispatch).
   */
  readRarEvidence?(requestId: string, cursor?: string): Promise<ApprovalReadState<ApprovalRarEvidencePage>>;
  decide(input: ApprovalDecisionInput): Promise<ApprovalDecisionResult>;
}

export interface ApprovalFixtureAdapterOptions {
  listState?: ApprovalReadState<readonly ApprovalListItem[]>;
  reviewStates?: Partial<Record<string, ApprovalReadState<ApprovalReview>>>;
  evidenceStates?: Partial<Record<string, ApprovalReadState<ApprovalRelatedEvidence>>>;
  /** Defaults to the historical fixture observation time for deterministic preview decisions. */
  now?: () => number;
  decide?: (input: ApprovalDecisionInput) => Promise<ApprovalDecisionResult>;
}

export const FIXTURE_REVIEWER: ApprovalActor = {
  displayName: "Morgan Lee",
  principal: "operator-b",
  role: "reviewer",
};

const FIXTURE_INITIATOR_A: ApprovalActor = {
  displayName: "Sam Chen",
  principal: "operator-a",
  role: "initiator",
};

const FIXTURE_INITIATOR_ALEX: ApprovalActor = {
  displayName: "Alex Rivera",
  principal: "operator-a-alex",
  role: "initiator",
};

const FIXTURE_INITIATOR_JORDAN: ApprovalActor = {
  displayName: "Jordan Reed",
  principal: "operator-a-jordan",
  role: "initiator",
};

const OBSERVED_AT = "2026-10-31T14:00:00Z";
// Historical fixture timestamps are intentional. The preview uses the recorded
// observation as its deterministic clock; tests can inject wall-clock time.
const DEFAULT_FIXTURE_NOW = Date.parse(OBSERVED_AT);

const FIXTURE_EVIDENCE: Record<string, readonly ApprovalEvidenceItem[]> = {
  "rar-demo-01": [
    {
      id: "evt-demo-01",
      occurredAt: "2026-10-31T13:54:00Z",
      category: "investigation",
      summary: "OOMKilled restarts and memory pressure were recorded for checkout-api.",
      actor: FIXTURE_INITIATOR_ALEX,
      redacted: false,
    },
  ],
  "rar-demo-02": [
    {
      id: "evt-demo-02",
      occurredAt: "2026-10-31T13:52:00Z",
      category: "investigation",
      summary: "OOMKilled restarts were reported.",
      actor: FIXTURE_INITIATOR_A,
      redacted: false,
    },
    {
      id: "evt-demo-03",
      occurredAt: "2026-10-31T13:53:00Z",
      category: "investigation",
      summary: "Memory growth continued during the observation window.",
      actor: null,
      redacted: true,
    },
  ],
  "rar-demo-03": [
    {
      id: null,
      occurredAt: "2026-10-31T13:56:00Z",
      category: "investigation",
      summary: "Recorded database remediation context is available, but the event identifier is not supplied.",
      actor: FIXTURE_INITIATOR_JORDAN,
      redacted: false,
    },
  ],
};

function fixtureEvidenceState(items: readonly ApprovalEvidenceItem[]): ApprovalRelatedEvidence {
  return { kind: "items", data: items };
}

/** A pending fixture review is expired when its recorded deadline passed the fixture clock. */
function fixtureExpired(deadline: string | null, now: number): boolean {
  if (!deadline) return false;
  const time = Date.parse(deadline);
  return Number.isFinite(time) && time <= now;
}

const FIXTURE_REVIEWS: Record<string, ApprovalReview> = {
  "rar-demo-01": {
    id: "rar-demo-01",
    requestNamespace: "demo-namespace",
    uid: "rar-demo-01-uid",
    reviewToken: null,
    parentRequestId: "rr-demo-01",
    target: { kind: "Deployment", name: "checkout-api", namespace: "payments" },
    source: { clusterId: "spoke-a", environment: "Production" },
    submitter: FIXTURE_INITIATOR_ALEX,
    reviewer: null,
    createdAt: "2026-10-31T13:46:00Z",
    deadline: "2026-10-31T14:21:00Z",
    expired: false,
    approvalRationale: "The production namespace requires human approval under the recorded policy decision.",
    investigationSummary: "The recorded investigation reports OOMKilled restarts and memory pressure in checkout-api.",
    workflowConfidence: 0.94,
    rcaConfidence: 0.91,
    confidenceLevel: "High",
    workflow: {
      id: "wf-demo-01",
      version: "1.0.7",
      displayName: "increase-container-memory",
      rationale: "The recorded recommendation supplies an exact workflow reference.",
      parameters: null,
    },
    reviewedContentVersion: "rar-demo-01/review-v1",
    relatedEvidence: {
      status: "ready",
      data: fixtureEvidenceState(FIXTURE_EVIDENCE["rar-demo-01"]),
      observedAt: OBSERVED_AT,
    },
    decision: {
      status: "pending",
      decision: null,
      actor: null,
      reason: null,
      decidedAt: null,
    },
  },
  "rar-demo-02": {
    id: "rar-demo-02",
    requestNamespace: "demo-namespace",
    uid: "rar-demo-02-uid",
    reviewToken: null,
    parentRequestId: "rr-demo-02",
    target: { kind: "Deployment", name: "demo-operator", namespace: "demo-operator" },
    source: { clusterId: "spoke-a", environment: "Production" },
    submitter: FIXTURE_INITIATOR_A,
    reviewer: null,
    createdAt: "2026-10-31T13:58:00Z",
    deadline: "2026-10-31T14:13:00Z",
    expired: false,
    approvalRationale: "A reviewed Git change respects the target's Argo CD desired-state path. A direct live patch could be reconciled away.",
    investigationSummary: "The operator continues to OOM after an earlier memory increase. The investigation reassesses the mechanism using current observations and prior outcomes.",
    // Low RCA confidence paired with high workflow-selection confidence: the
    // combination #180 exists to keep visible and distinct (#2586 evidence).
    workflowConfidence: 0.9,
    rcaConfidence: 0.42,
    confidenceLevel: "High",
    workflow: {
      id: "wf-demo-01",
      version: "1.0.7",
      displayName: "increase-memory-limits-gitops-v1",
      rationale: "A reviewed Git change respects the target's Argo CD desired-state path.",
      parameters: null,
    },
    reviewedContentVersion: "rar-demo-02/review-v1",
    relatedEvidence: {
      status: "unavailable",
      message: "Related evidence is unavailable. The loaded RAR context remains reviewable.",
    },
    decision: {
      status: "pending",
      decision: null,
      actor: null,
      reason: null,
      decidedAt: null,
    },
  },
  "rar-demo-03": {
    id: "rar-demo-03",
    requestNamespace: "demo-namespace",
    uid: "rar-demo-03-uid",
    reviewToken: null,
    parentRequestId: "rr-demo-03",
    target: { kind: "StatefulSet", name: "orders-db", namespace: "orders" },
    source: { clusterId: "spoke-b", environment: "Production" },
    submitter: FIXTURE_INITIATOR_JORDAN,
    reviewer: null,
    createdAt: "2026-10-31T13:59:00Z",
    deadline: "2026-10-31T14:27:00Z",
    expired: false,
    approvalRationale: "Recorded evidence describes a database workload incident.",
    investigationSummary: "Exact remediation and parameter detail is not supplied in this fixture read.",
    // RCA confidence not supplied by this read: unknown, not zero.
    workflowConfidence: 0.76,
    rcaConfidence: null,
    confidenceLevel: "Medium",
    workflow: {
      id: "wf-demo-03",
      version: "1.0.0",
      displayName: "Recorded database remediation",
      rationale: null,
      parameters: null,
    },
    reviewedContentVersion: "rar-demo-03/review-v1",
    relatedEvidence: {
      status: "partial",
      data: fixtureEvidenceState(FIXTURE_EVIDENCE["rar-demo-03"]),
      missingFields: ["relatedEvidence.data[0].id"],
      observedAt: OBSERVED_AT,
    },
    decision: {
      status: "pending",
      decision: null,
      actor: null,
      reason: null,
      decidedAt: null,
    },
  },
  "rar-demo-04": {
    id: "rar-demo-04",
    requestNamespace: "demo-namespace",
    uid: "rar-demo-04-uid",
    reviewToken: null,
    parentRequestId: "rr-demo-04",
    target: { kind: "Deployment", name: "search-api", namespace: "search" },
    source: { clusterId: "spoke-b", environment: "Production" },
    submitter: FIXTURE_INITIATOR_A,
    reviewer: null,
    createdAt: "2026-10-31T14:01:00Z",
    deadline: "2026-10-31T14:29:00Z",
    expired: false,
    approvalRationale: "The recorded policy requires a human decision for this change.",
    investigationSummary: "The recorded investigation connects the search-api errors to a recent configuration change with an explicitly recorded low RCA certainty.",
    workflow: {
      id: "wf-demo-04",
      version: "2.1.0",
      displayName: "rollback-configuration-change",
      rationale: "The recorded recommendation supplies an exact rollback reference.",
      parameters: null,
    },
    // Explicit zero RCA confidence: a recorded 0, distinct from unknown.
    workflowConfidence: 0.88,
    rcaConfidence: 0,
    confidenceLevel: "High",
    reviewedContentVersion: "rar-demo-04/review-v1",
    relatedEvidence: {
      status: "empty",
      observedAt: OBSERVED_AT,
    },
    decision: {
      status: "pending",
      decision: null,
      actor: null,
      reason: null,
      decidedAt: null,
    },
  },
};

const FIXTURE_LIST: readonly ApprovalListItem[] = Object.values(FIXTURE_REVIEWS).map((review) => ({
  id: review.id,
  namespace: "demo-namespace",
  parentRequestId: review.parentRequestId,
  target: review.target,
  source: review.source,
  submitter: review.submitter,
  createdAt: review.createdAt,
  deadline: review.deadline,
  status: review.decision.status,
  workflowConfidence: review.workflowConfidence,
  rcaConfidence: review.rcaConfidence,
  confidenceLevel: review.confidenceLevel,
}));

function isDataState<T>(state: ApprovalReadState<T>): state is ApprovalDataState<T> {
  return state.status === "ready" || state.status === "partial" || state.status === "stale";
}

function copyReview(review: ApprovalReview): ApprovalReview {
  return {
    ...review,
    requestNamespace: "demo-namespace",
    target: { ...review.target },
    source: { ...review.source },
    workflow: review.workflow
      ? { ...review.workflow, parameters: review.workflow.parameters ? { ...review.workflow.parameters } : null }
      : null,
    decision: { ...review.decision },
  };
}

function makeDefaultReviewStates(now: () => number): Map<string, ApprovalReadState<ApprovalReview>> {
  return new Map(
    Object.entries(FIXTURE_REVIEWS).map(([requestId, review]) => {
      const data = copyReview(review);
      data.expired = fixtureExpired(review.deadline, now());
      const status = data.expired && data.decision.status === "pending" ? "expired" : data.decision.status;
      data.decision = { ...data.decision, status };
      return [
        requestId,
        { status: "ready", data, observedAt: OBSERVED_AT } satisfies ApprovalReadState<ApprovalReview>,
      ];
    }),
  );
}

function makeDefaultEvidenceStates(): Map<string, ApprovalReadState<ApprovalRelatedEvidence>> {
  return new Map([
    ["rar-demo-01", { status: "ready", data: fixtureEvidenceState(FIXTURE_EVIDENCE["rar-demo-01"]), observedAt: OBSERVED_AT }],
    ["rar-demo-02", { status: "unavailable", message: "Related evidence is unavailable. The loaded RAR context remains reviewable." }],
    ["rar-demo-03", { status: "partial", data: fixtureEvidenceState(FIXTURE_EVIDENCE["rar-demo-03"]), missingFields: ["relatedEvidence.data[0].id"], observedAt: OBSERVED_AT }],
  ]);
}

export function createApprovalFixtureAdapter(options: ApprovalFixtureAdapterOptions = {}): ApprovalReviewAdapter {
  const configuredNow = options.now ?? (() => DEFAULT_FIXTURE_NOW);
  const reviewStates = makeDefaultReviewStates(configuredNow);
  const evidenceStates = makeDefaultEvidenceStates();

  for (const [requestId, state] of Object.entries(options.reviewStates ?? {})) {
    if (state) reviewStates.set(requestId, state);
  }
  for (const [requestId, state] of Object.entries(options.evidenceStates ?? {})) {
    if (state) evidenceStates.set(requestId, state);
  }

  const configuredListState = options.listState;
  const configuredDecision = options.decide;

  return {
    source: "fixture",
    now: configuredNow,
    async list() {
      if (configuredListState) return configuredListState;

      const items = FIXTURE_LIST.map((item) => {
        const reviewState = reviewStates.get(item.id);
        if (!reviewState || !isDataState(reviewState)) return item;
        // #314: the list row mirrors only the decision status. It never
        // carries a reviewer key: the list read is not an attribution
        // surface (the live contract emits no list reviewer; attribution
        // lives on the review read).
        return { ...item, status: reviewState.data.decision.status };
      });
      return { status: "ready", data: items, observedAt: OBSERVED_AT };
    },

    async read(requestId) {
      return reviewStates.get(requestId) ?? {
        status: "missing",
        message: `Approval request ${requestId} was not found in the fixture scope.`,
      };
    },

    async retryEvidence(requestId) {
      const current = evidenceStates.get(requestId) ?? {
        status: "missing",
        message: `Related evidence for ${requestId} was not found in the fixture scope.`,
      } satisfies ApprovalReadState<ApprovalRelatedEvidence>;

      if (current.status !== "unavailable") return current;

      const recovered: ApprovalReadState<ApprovalRelatedEvidence> = {
        status: "ready",
        data: fixtureEvidenceState(FIXTURE_EVIDENCE[requestId] ?? []),
        observedAt: OBSERVED_AT,
      };
      evidenceStates.set(requestId, recovered);

      const reviewState = reviewStates.get(requestId);
      if (reviewState && isDataState(reviewState)) {
        reviewStates.set(requestId, {
          ...reviewState,
          data: { ...reviewState.data, relatedEvidence: recovered },
        });
      }
      return recovered;
    },

    async decide(input) {
      if (configuredDecision) return configuredDecision(input);

      const current = reviewStates.get(input.requestId);
      if (!current || !isDataState(current)) {
        return { status: "unknown", message: "The fixture review could not be read before deciding." };
      }
      if (current.data.decision.status !== "pending") {
        return { status: "conflict", message: "This fixture request was already decided elsewhere." };
      }
      if (input.requestUid !== null && current.data.uid !== null && current.data.uid !== input.requestUid) {
        return { status: "stale", message: "The RAR identity is stale. Re-read before deciding." };
      }
      if (current.data.reviewedContentVersion !== input.reviewedContentVersion) {
        return { status: "stale", message: "The reviewed fixture content is stale. Re-read before deciding." };
      }
      if (!input.reason.trim()) {
        return { status: "unknown", message: "A decision reason is required." };
      }
      const deadlineTime = current.data.deadline ? Date.parse(current.data.deadline) : Number.NaN;
      if (Number.isFinite(deadlineTime) && deadlineTime <= configuredNow()) {
        return { status: "expired", message: "This fixture approval has expired." };
      }

      const decidedAt = new Date().toISOString();
      const receipt: ApprovalFixtureDecisionReceipt = {
        source: "fixture",
        requestId: input.requestId,
        requestUid: input.requestUid,
        decision: input.decision,
        actor: input.reviewer,
        reason: input.reason,
        decidedAt,
      };
      const nextReview: ApprovalReview = {
        ...current.data,
        reviewer: input.reviewer,
        decision: {
          status: input.decision === "Approved" ? "approved" : "rejected",
          decision: input.decision,
          actor: input.reviewer,
          reason: input.reason,
          decidedAt,
        },
      };
      reviewStates.set(input.requestId, { ...current, data: nextReview });
      return { status: "accepted", receipt };
    },
  };
}

export function formatUnknown(value: string | null | undefined): string {
  return value?.trim() ? value : "Unknown";
}

/** Renders a value this read does not supply, distinct from an empty value. */
export function formatNotSupplied(value: string | null | undefined): string {
  return value?.trim() ? value : "Not supplied by this read";
}

/**
 * Formats a backend-supplied confidence fraction (0–1). `null` means the
 * contract omitted the value: unknown, never 0%. An explicit 0 renders as
 * "0%". Non-finite or out-of-range values are surfaced as unknown rather
 * than coerced into a fabricated number. The browser never computes a score;
 * this only rounds a supplied value for display.
 */
export function formatConfidenceScore(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0 || value > 1) return "Unknown";
  return `${Math.round(value * 100)}%`;
}

/** Formats the qualitative confidence level; it qualifies workflow-selection confidence. */
export function formatConfidenceLevel(level: string | null): string {
  return formatUnknown(level);
}

export function formatTarget(target: ApprovalTarget): string {
  const kind = formatUnknown(target.kind);
  const name = formatUnknown(target.name);
  return `${kind}/${name}`;
}

export function formatApprovalTimestamp(value: string | null | undefined): string {
  if (!value) return "Unknown";
  const date = new Date(value);
  if (isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date);
}
