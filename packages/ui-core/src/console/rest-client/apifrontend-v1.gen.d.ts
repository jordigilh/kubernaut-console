/* GENERATOR-LIMITATIONS BEGIN
 *
 * This file is GENERATED (pnpm --filter @kubernaut/ui-core run gen:oas) from
 * the vendored, pinned contract packages/ui-core/oas/apifrontend-v1.yaml.
 * The vendored YAML — together with packages/ui-core/oas/pin.json — is the
 * contract source of truth (DD-API-001), NOT these generated types. Four
 * known type-safety over-statements of openapi-typescript 7.13 are documented
 * here so no consumer trusts the generated type where the schema is looser:
 *
 * 1. ConsoleRemediationCaseWorkspaceWithheld (yaml lines 3448-3449): the
 *    schema's `not: { required: [workspace] }` forbids a workspace record on
 *    withheld (unverified/missing) outcomes; openapi-typescript does not
 *    support the JSON-Schema `not` keyword, so the generated type still
 *    permits the combination. Runtime enforcement lives in
 *    investigations-read.ts: a withheld outcome carrying workspace data
 *    fails closed as unavailable (AC-6).
 * 2. BackendIncarnationConditional429 (yaml lines 2036-2038): the schema
 *    marks X-Kubernaut-Backend-Incarnation `required: false` (a
 *    pre-authentication 429 omits it); openapi-typescript emits the header
 *    key as required-typed in the generated 429 declarations. No console
 *    code reads this header (zero non-generated references).
 * 3. postA2AStatus 200 body (issue #509, pin 51e97aaf; yaml lines
 *    353-359): the 200 text/event-stream media type is
 *    oneOf[StatusUpdateFrame, StatusClosingFrame] — openapi-typescript
 *    types the response body as a SINGLE frame union, but the wire body is
 *    a SEQUENCE of frames (status/update frames, a status/closing frame,
 *    interleaved `: heartbeat` comment frames per DD-AF-008). The generated
 *    type over-states the body by a frame-count of one-to-many. No console
 *    code consumes the 200 body type (zero non-generated references);
 *    sse-reader.ts is the frame TRANSPORT (it splits frames and JSON-parses
 *    each data line, checking nothing against the frame schemas), and the
 *    runtime enforcement is a2a-status-client.ts's narrowing guards
 *    (asStatusUpdateParams / asStatusClosingParams — params-only scope;
 *    the envelope's jsonrpc/id members are unchecked, method routing
 *    discriminates the frame and a stray member has no consumer).
 * 4. Request-id precision (issue #509, pin 51e97aaf; StatusSubscribeRequest
 *    at yaml lines 2316-2327, pre-existing twins JsonRpcRequest.id at
 *    2259-2262 and JsonRpcResponse.id at 2279-2282): the schemas declare
 *    the request id as oneOf[string, integer] with NO upper bound, and the
 *    backend echoes it byte-for-byte as raw bytes (an ABSENT id is echoed
 *    as null); the generated `id?: string | number` over-states a TS
 *    number's reach — JSON numbers parsed as IEEE doubles lose precision
 *    above 2^53. No console code PARSES the echoed id: the echo rides the
 *    HTTP 400 error envelope (JsonRpcResponse), and postForSSE never reads
 *    a non-OK body (it returns only {kind, status, statusText}); the
 *    client only WRITES string ids. (The in-stream `parsed.error` branch
 *    is a legacy lane the ratified backend never emits — failures are
 *    HTTP-level; the 400 envelope's rr_not_found is therefore surfaced as
 *    a generic fatal today. Receipted as a #509 plan residual:
 *    400-envelope parsing is follow-up work.)
 *
 * Hand-narrowing the generated types is deliberately NOT done: gen:oas
 * overwrites this file wholesale, so any hand override would be silently
 * destroyed by the next regeneration.
 *
 * Re-audit note (issue #381, pin 008641737, 2026-12-17): the 16 new
 * ConsoleExecutionHistory* schemas were audited against openapi-typescript
 * 7.13 and introduce NO new over-statement — they use only constructs the
 * existing contract already exercises (enum, const — emitted as literal
 * types, e.g. source: "workflow-execution-history" — additionalProperties:
 * false, format, pattern, length bounds). The records listed then (1-2)
 * were the audit's complete list at that pin (record 4 was later found to
 * have been carried unrecorded); their yaml line citations were
 * re-anchored to the new spec.
 * Re-audit note (issue #386, pin 44c62c813, 2026-12-19): the delta vs the
 * previous pin is DESCRIPTION-ONLY (77 lines inside description blocks —
 * observed_at envelope wording and the #2842 row-qualified effectiveness
 * semantics); no schema, example, or response-shape change, so the records
 * then listed (1-2) still stood at that pin; their line citations were
 * re-anchored once more.
 * Re-audit note (issue #509, pin 51e97aaf, 2026-12-30): the delta vs the
 * previous pin adds the six Status* schemas (the ratified /a2a/status SSE
 * frame contract, kubernaut#2974), the SessionEvent-family schemas
 * (SessionEvent, SessionEventPayload, SessionTranscriptPage,
 * TranscriptCursor) and the /api/v1/console/sessions/{sessionID}/events
 * route, fresh-start description prose, and nine new optional follow-up
 * string fields on AuditLifecycleEvent (question, answer, context_as_of,
 * mcp_session_id, terminal_phase, bound_principal, requested_rr_id,
 * refusal_correlation, followup_exchange_id — plain optional strings,
 * audited: no new over-statement). The constructs are ones the existing
 * contract already exercises (const — emitted as literal types; oneOf —
 * emitted as unions, e.g. the 200 media type's StatusUpdateFrame |
 * StatusClosingFrame; additionalProperties open records; format). ONE
 * over-statement is minted by this very delta and recorded above: record
 * 3 (the postA2AStatus SSE body sequence). Record 4 (request-id
 * precision) was carried UNRECORDED by JsonRpcRequest.id /
 * JsonRpcResponse.id before this pin and is now recorded; their yaml line
 * citations were re-anchored along with the existing records'
 * (3448-3449, 2036-2038).
 * Reassessment of the records is AUTOMATED (issue #317): oas/pin.json
 * records the generator version these records were audited against;
 * verify:oas fails and gen:oas refuses to regenerate on ANY version drift
 * (up or down; override OAS_ALLOW_GENERATOR_DRIFT=1 only for the re-audit
 * regeneration itself), and the scheduled
 * .github/workflows/oas-generator-drift.yml probe flags newly published
 * upstream versions weekly. The records above are claims about generator
 * CAPABILITY, so they must be re-audited when the generator landscape
 * changes, not only when this repo upgrades.
 * GENERATOR-LIMITATIONS END */
/**
 * This file was auto-generated by openapi-typescript.
 * Do not make direct changes to the file.
 */

export interface paths {
    "/healthz": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Liveness probe
         * @description Returns "ok" when the process is alive. Does not check downstream dependencies.
         */
        get: operations["getHealthz"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/readyz": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Readiness probe
         * @description Returns "ok" when the service is ready to accept traffic (JWKS loaded, dependencies reachable). Returns 503 during drain.
         */
        get: operations["getReadyz"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/metrics": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Prometheus metrics endpoint
         * @description Exposes all af_* Prometheus metrics in OpenMetrics format.
         */
        get: operations["getMetrics"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/.well-known/agent-card.json": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * A2A Agent Card
         * @description Returns the agent's self-describing manifest per the A2A protocol specification.
         *     Unauthenticated callers receive a shell card (metadata only, empty skills array).
         *     Authenticated callers receive the full card including available skills scoped to
         *     their RBAC role.
         */
        get: operations["getAgentCard"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/.well-known/kubernaut-console-contract.json": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * API Frontend backend-incarnation contract
         * @description Returns the opaque backend incarnation used by the Console to fence
         *     stale work after an API Frontend process replacement. This endpoint is
         *     public through the same-origin API path, contains no credentials or
         *     user identity, and is never cached.
         */
        get: operations["getConsoleBackendContract"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/a2a/invoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A2A JSON-RPC 2.0 endpoint
         * @description Accepts A2A protocol messages (JSON-RPC 2.0). Supported methods include
         *     message/send. Requires Bearer JWT authentication.
         *
         *     Session attachment (BR-SESS-020/BR-SESS-026): a send either
         *     resumes an existing session or starts a fresh one, governed by TWO
         *     independent windows:
         *
         *     - Empty contextId: the server MAY redirect to the caller's active
         *       contextId (multi-turn continuity, BR-SESS-020). That redirect is
         *       bounded by the ActiveContextRegistry window — a 2h max TTL and a
         *       10m idle timeout. These bounds are contract-stable defaults, not
         *       deploy-time configuration; clients must not hardcode assumptions
         *       about them. On redirect the target session is itself subject to
         *       session-store residency (below). Past the window (no entry,
         *       idle-expired, or cleared on session completion) a NEW contextId is
         *       minted and a fresh session starts.
         *     - Explicit contextId: bounded by session-store residency only
         *       (process-bound in-memory store; a restart loses every session).
         *       The ActiveContextRegistry window does NOT apply. While the store
         *       holds the session, a send resumes it with full history. After store
         *       loss the send silently starts a fresh EMPTY session reusing the
         *       SAME contextId; kubernaut_reconnect is the honest recovery path
         *       for that state.
         *
         *     Fresh-start discriminator (BR-SESS-026): message/send responses carry
         *     `result.metadata["kubernaut_context_started"] = "fresh_start"` exactly
         *     when the send created a new session. The FINAL task event is
         *     authoritative: its absence of the key means the session was resumed —
         *     but ONLY for sends that resolved a session. A send that failed before
         *     session resolution (prepareSession or session-creation failure)
         *     carries no create-versus-resume receipt; absence there means
         *     neither. Stream events serialized before session creation MAY lack
         *     the key; clients must read the final event. The key is scoped to this
         *     response only; it is not persisted into the session-transcript read
         *     projection. The stamp is scoped to the send's own response:
         *     `tasks/resubscribe` streams never carry it (clients must not apply
         *     the final-event rule there), and the key may persist on the stored
         *     task object visible to `tasks/get` — the send response is the
         *     authoritative read.
         *
         *     Audit (AU-2/AU-3): every fresh start emits a `session.created` audit
         *     event for the resulting session_id (= contextId); the transition
         *     receipt is the request-carried contextId combined with that event.
         */
        post: operations["postA2AInvoke"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A2A JSON-RPC 2.0 root alias
         * @description Compatibility alias for POST /a2a/invoke. Identical behavior, auth, and
         *     rate limiting. Added for kagenti and A2A ecosystem clients that POST
         *     JSON-RPC messages to the root path per de facto convention.
         */
        post: operations["postA2ARoot"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/mcp": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * MCP Streamable HTTP endpoint
         * @description Model Context Protocol endpoint (Streamable HTTP transport, spec 2025-03-26).
         *     Accepts JSON-RPC 2.0 requests for initialize, tools/list, tools/call, etc.
         *     Responds with application/json or text/event-stream depending on Accept header.
         *     Requires Bearer JWT authentication. Returns 501 when MCP is disabled.
         */
        post: operations["postMCP"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/a2a/status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * A2A status subscription
         * @description Authenticated status subscription endpoint. Successful subscriptions
         *     stream Server-Sent Events. Parse and body-limit failures remain HTTP
         *     400 JSON-RPC invalid_request responses; authenticated responses include
         *     the backend-incarnation lifecycle header.
         *
         *     Stream lifecycle (DD-AF-008): the current phase is sent as the first
         *     status/update on subscribe; a terminal phase closes the stream after a
         *     final status/update (final=true); a status/closing frame pre-warns
         *     ~5s before the token deadline; 15s heartbeat keep-alives are SSE
         *     comment frames (`: heartbeat`) carrying no data payload; watch
         *     reconnection is transparent to the client. Each data frame is a
         *     JSON-RPC 2.0 notification envelope (no id) whose method names the
         *     frame type. Failures are HTTP-level, never in-stream frames: parse
         *     and body-limit rejections return invalid_request, a wrong method
         *     returns method_not_found, an empty rr_id returns invalid_params,
         *     and an unknown RemediationRequest returns rr_not_found, all via
         *     the documented 400 JSON-RPC response (error-code table in
         *     DD-AF-008).
         */
        post: operations["postA2AStatus"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/policies/scope": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read sanitized policy and managed-scope metadata
         * @description Returns the authenticated Console projection of effective managed scope,
         *     configured policy identity/revision metadata, the operator-supplied
         *     AIAnalysis approval threshold, and bounded historical evaluations.
         *     Policy source, secrets, arbitrary labels, and full Kubernetes objects are
         *     never returned. The hub cluster (an absent `cluster_id`; a
         *     supplied-but-empty `cluster_id` is rejected with 400) is
         *     the only supported list target for
         *     this release; non-local policy-scope listing remains unsupported
         *     (state-only `unavailable`), while a denied non-local namespace-list SAR
         *     returns `403 forbidden` before the read. The endpoint is same-origin compatible and
         *     requires the verified interactive user identity from the Bearer token.
         */
        get: operations["getConsolePolicyScope"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/policies/context": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the two-engine policy context projection
         * @description Returns the authenticated, policy-centric Console projection of the two
         *     Rego policy engines: AIAnalysis (approval.rego) and SignalProcessing
         *     (policy.rego). Each engine carries its loaded revision, policy ConfigMap
         *     update metadata, runtime health, a capped read-only Rego disclosure and
         *     bounded recorded evaluations with server-issued case links.
         *
         *     `revision` is the sha256 of the policy ConfigMap key content read by AF
         *     at request time (`revisionSource=configMap-content`), not the
         *     evaluator's in-memory hash. The evaluator persists the same digest as
         *     bare 64-character hex; this read normalizes `recentEvaluations[].policyHash`
         *     to the `sha256:`-prefixed form so it can be compared directly with
         *     `revision`. The only possible skew is kubelet mount propagation plus
         *     hot-reload pickup of the same file; it is a content fingerprint for
         *     change detection, not an assigned version.
         *
         *     Policy source text is returned read-only by explicit design-owner
         *     decision. No secrets, GitOps drift claims or
         *     mutation surface are exposed. The endpoint is GET-only, accepts no query
         *     parameters, and requires the verified interactive user identity.
         *
         *     Trust boundary: the policy ConfigMap name/key are operator-controlled
         *     runtime metadata in AF's namespace. Runtime-config write access can
         *     redirect this disclosure to another key in that namespace; that
         *     confused-deputy surface is a documented accepted risk pending an
         *     operator-managed policy ConfigMap marker (DD-AF-021).
         *
         *     Visibility is persona-scoped, not per-target: per DD-AF-020 rule 7,
         *     per-user visibility scoping is out of scope, so one
         *     capability grant exposes recorded remediation identities and decisions
         *     across namespaces. Case links target the audit-lifecycle read, which
         *     enforces its own separate capability.
         */
        get: operations["getConsolePolicyContext"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/inventory/managed-resources": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List sanitized managed-resource inventory
         * @description Returns bounded, cursor-paginated managed-resource identity metadata.
         *     Hub inventory is selected by OMITTING the cluster_id parameter
         *     (supplied-but-empty is rejected with 400 ratified contract);
         *     non-local lists dispatch to the FMC
         *     inventory endpoint (`fleet.fmc.endpoint`), gated by the non-local
         *     namespace-list SAR (a denial returns `403 forbidden` state-only), and
         *     fail closed state-only `unavailable` when that endpoint is not
         *     configured — they never fall back to the hub reader.
         */
        get: operations["listConsoleManagedResources"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/inventory/managed-resources/{resourceID}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one sanitized managed-resource identity
         * @description Resolves an opaque resource ID without decoding target identity from the
         *     URL. Local exact reads require a target-scope SAR; non-local exact reads
         *     are authorized by the non-local namespace-list SAR before the remote
         *     managed-scope checker. A local target denial is intentionally
         *     indistinguishable from absence.
         */
        get: operations["getConsoleManagedResource"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/workflows": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List the sanitized workflow catalog
         * @description Returns the authenticated, read-only Console projection of the workflow
         *     catalog, read directly from the etcd RemediationWorkflow/ActionType CRDs
         *     (DD-WORKFLOW-018; the retired DataStorage workflow REST API is never
         *     consulted). Each item is one stored workflow version record: only
         *     stored fields are projected and absent optional fields are omitted,
         *     never synthesized. Requires the `kubernaut_list_workflows` capability
         *     SAR; service-account identities are rejected on the Console surface.
         *     The catalog is hub-global: there is no cluster dimension. A source
         *     record without a resolvable identity (status.workflowId or
         *     spec.version absent) is skipped and reported through
         *     `completeness=partial` rather than silently shrinking the catalog.
         */
        get: operations["listConsoleWorkflows"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/workflows/{workflowId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one exact stored workflow version by content-hash id
         * @description Resolves a workflow by its exact deterministic content-hash id
         *     (status.workflowId). The id is 1:1 with the stored content, including
         *     the version, so no version parameter is accepted: the version is
         *     served from the resolved record, never supplied by the caller
         *     (maintainer contract change, 2026-12-02).
         *     An unknown id returns `404` not_found. The route rejects every query
         *     parameter (closed parameter set): legacy `?version=` links fail with
         *     `400` — there is deliberately no back-compat surface. Requires the
         *     `kubernaut_get_workflow` capability SAR; service-account identities
         *     are rejected on the Console surface. Only stored fields are returned.
         */
        get: operations["getConsoleWorkflow"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/audit/lifecycle": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the sanitized remediation lifecycle audit trail by correlation ID
         * @description Returns one bounded, newest-first page of the typed, sanitized,
         *     redacted projection of correlation-scoped audit events (BR-AUDIT-005
         *     lifecycle reconstruction). Strictly read-only (FedRAMP
         *     AU-9): GET is the only method; no delete, clear, edit or export path
         *     exists anywhere on this contract. Authorization is the narrow
         *     `kubernaut_get_audit_trail` SAR grant (the l3-audit persona via the
         *     kubernaut-tool-audit ClusterRole, AC-6) — not a general audit
         *     entitlement. Ordering is pinned server-side: `event_timestamp DESC,
         *     event_id DESC` (newest first, stable event-id tie-break), and
         *     `next_cursor` is the only forward mechanism (it encodes the next page
         *     offset; `offset` is informational). An invalid, expired or
         *     non-forward cursor is a 400, never silent data loss. Per-event human
         *     attribution (AU-3): `actor.kind=human` means `actor.name` is the real
         *     acting user identity; `acting_user` (payload lineage:
         *     acting_user/created_by/delegated_user) takes precedence when both are
         *     present and is additionally set for service actors acting on a human's
         *     behalf (delegation). `state=stale` is never emitted by this read:
         *     audit events are immutable historical records with no source
         *     freshness semantics. The projection is an allowlist
         *     (`additionalProperties: false` on every schema): no raw event_data,
         *     actor IP, error message or chain hash is ever returned.
         *     Pages are not snapshots: audit events appended between page requests
         *     can shift the content of subsequent offset pages (skips or repeats
         *     with no error). Clients detecting drift should restart paging from
         *     the first page; `total` changing across pages is the drift signal.
         */
        get: operations["getConsoleAuditLifecycle"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/sessions/{sessionID}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the console-typed session-transcript projection for one session
         * @description Returns the sanitized, console-typed projection of one interactive
         *     session's stored transcript events (BR-INTERACTIVE-013):
         *     a resync read that restores durable-content parity (Q&A turns, tool
         *     results, decisions) — never ephemeral progress. Strictly read-only
         *     (FedRAMP AU-9): GET is the only method; no mutation, delete, clear
         *     or export surface exists on this path.
         *
         *     Authorization (AC-6) is the narrow
         *     `kubernaut_get_session_transcript` capability SAR plus session
         *     ownership: the caller must be the session's owning user; service
         *     accounts are rejected. The check runs fail-closed before the session
         *     source is queried (an authorizer infrastructure failure is
         *     `unavailable`, never an allowed or ambiguous read).
         *
         *     Filter composition (floor-then-cursor-then-tail, composed
         *     server-side over the full store): `after` (RFC3339, inclusive:
         *     events with Timestamp >= after) applies FIRST; a supplied
         *     `cursor` bound then excludes the cursor's own event and
         *     everything above its stored position; `tail` finally selects
         *     the most recent N bound-passing events. A floor-qualifying
         *     event is never silently dropped by the tail window: any cut
         *     of floor-passing events is reported via `completeness:
         *     truncated`. State-only (nil-Content) entries occupy no window
         *     slot; all-nil-parts entries consume slots but project nothing —
         *     a cut past them collapses to the last projectable event.
         *
         *     Backward paging: `cursor` walks OLDER pages below the
         *     tail window's cut — the resync recovery walk. The cursor is the
         *     opaque `message_id` of the oldest event of the page above
         *     (stable across reads, per the message_id stability amendment);
         *     the server resolves it to its stored event and serves the window
         *     strictly below it. Composes `after` floor first, then the cursor
         *     bound (stored append order), then `tail` (most recent N of the
         *     bound-passing events). Each page is the exact complement of the
         *     one above; `completeness: truncated` while older floor-passing
         *     events remain — all-nil-parts entries are floor-passing events
         *     that count as remaining, so a page sitting above a region of
         *     only non-projecting entries is still truncated and the walk
         *     continues — so the client keeps walking with the page's new
         *     oldest `message_id` until `completeness: complete`. A
         *     well-formed cursor that does not resolve against this session's
         *     stored parts — including one naming another session's event —
         *     is `not_found` (honest unavailable — restart and retention loss
         *     already fail closed `not_found`), never an empty-but-successful
         *     page and never another session's events; a cursor failing the
         *     TranscriptCursor shape is rejected 400 before resolution. A
         *     walk legitimately reaching the floor or the bottom of the store
         *     serves state=empty, completeness=complete; a bounded region
         *     holding nothing projectable likewise collapses to that honest
         *     empty complete page (the walk has no continuation key and
         *     ends). Full history scroll UI remains out of scope; the cursor
         *     only serves the resync recovery walk.
         *
         *     `message_id` is a server-assigned deterministic composite of
         *     invocation_id, event timestamp and per-invocation sequence. It is
         *     stable across reads and restarts of the process-bound store, always
         *     present, and opaque; clients must not parse it. Pre-change live
         *     sessions never received the composite on the stream, so console
         *     stitching for them falls back to timestamp dedup with same-timestamp
         *     tie ambiguity (forward-only bridge; console tolerates).
         *
         *     Honest limits (documented, never silent): the store is process-bound
         *     — a restart loses every session, and a resync of a lost session is
         *     `not_found`, never an empty page; terminal retention deletion is
         *     likewise `not_found`. Read/send window pairing is intended,
         *     bounded by DIFFERENT stores: the read is bounded by
         *     read-eligibility (CRD existence), the send by session-store
         *     residency. After a store loss a transcript read is `not_found`
         *     AND a send with the same contextId starts a fresh session. After
         *     retention deletion the read is `not_found` while the send may
         *     still resume the retained in-memory session (no fresh start, no
         *     stamp) until that store itself loses it — the two windows are
         *     independent, never contradictory. Ephemeral progress (live
         *     status metadata such as investigation or verification-step
         *     indicators) is stream-only and never reconstructable from this
         *     read. Oversized tool results are trimmed at storage before this
         *     read; model text and user messages are stored untrimmed.
         *
         *     Approvals carry only a durable lightweight `approval_ref` reference
         *     marker inside the payload when recorded; the approval action surface
         *     is never part of this transcript (RAR-08 independent approval
         *     journey, NAV-04 approval-only routes).
         *
         *     `kind` is an open string: clients must render unknown kinds as
         *     opaque generic messages, never drop them. The projection is an
         *     allowlist (`additionalProperties: false` on every schema): internal
         *     storage-assigned event IDs, state deltas, branch and isolation-scope
         *     metadata never cross the wire. The serialized response is bounded
         *     server-side; an over-budget projection fails closed `unavailable`.
         */
        get: operations["getConsoleSessionEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/clusters": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List sanitized fleet-registry cluster identities
         * @description Returns the permission-scoped fleet-registry cluster identity and
         *     classification projection for the Console Clusters screen (DD-AF-020). Registry identity and classification only — no
         *     health inference, provider, Kubernetes version, node count,
         *     last-seen or remediation state is exposed or inferred, and internal
         *     registry fields (MCP endpoints, tool prefixes, registration
         *     namespace) are never returned. The list is parameterless; any query
         *     parameter is rejected. The registry snapshot is all-or-nothing:
         *     fleet-disabled deployments and a registry that has not completed
         *     sync fail closed state-only `unavailable` — never a local fallback,
         *     never an empty page. Authorized by the
         *     `kubernaut_list_fleet_clusters` capability SAR; service accounts
         *     are rejected.
         */
        get: operations["listConsoleClusters"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/clusters/{clusterID}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one sanitized fleet-registry cluster identity
         * @description Returns the exact registry identity/classification for one
         *     referenced cluster. Unknown or out-of-scope references fail closed
         *     with a typed `not_found` state envelope and never fall back to
         *     another record or the list; a registry that cannot answer fails
         *     closed `unavailable`. Authorized by the
         *     `kubernaut_get_fleet_cluster` capability SAR; service accounts are
         *     rejected.
         */
        get: operations["getConsoleCluster"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/remediation-cases": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List sanitized remediation-case summaries
         * @description Returns the permission-scoped remediation-case list projection for
         *     the Console remediation tracking screen (BR-API-021).
         *     Rows project recorded RemediationRequest identity, phase, target
         *     kind/name and the RR-spec-sourced alert scope only — no live
         *     signal join, no inference. Filters (phase, kind, name) are
         *     validated server-side; every other query parameter is rejected.
         *     Paging is an opaque forward cursor with limit and has_more — the
         *     CRD list has no honest total, so none is fabricated, and has_more
         *     is conservative (a full page reports has_more=true because
         *     further-row existence is unknown across a re-list). Page drift is
         *     best-effort: concurrent inserts/deletes may skip or duplicate
         *     across pages. The stale state is never emitted (direct K8s reads
         *     are observed-now). Authorized by the
         *     `kubernaut_list_remediation_cases` capability SAR; service
         *     accounts are rejected.
         */
        get: operations["listConsoleRemediationCases"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/remediation-cases/{rrID}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one typed remediation case
         * @description Returns the exact typed case projection for one referenced
         *     RemediationRequest: spec (including the RR-spec-sourced alert
         *     scope), lifecycle (overall phase, phase progress, conditions,
         *     timestamps, completion status) and attribution (mutation-only
         *     operator audit, explicit not-recorded marker, plus a bounded
         *     DataStorage correlation enrichment that degrades the read to
         *     partial — never silently omitted at runtime). Unknown or malformed
         *     references fail closed; the resolved case id must equal the
         *     requested rr_id (exact-identity binding, never a substitution).
         *     Authorized by the `kubernaut_get_remediation_case` capability SAR;
         *     service accounts are rejected.
         */
        get: operations["getConsoleRemediationCase"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/remediation-cases/{rrID}/workspace": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the verified investigation workspace relationship
         * @description Returns the InvestigationSession workspace relationship for one
         *     referenced RemediationRequest, verified by the IS-specific
         *     predicate (ownerReference GVK+Name+UID match against the RR, no
         *     Controller requirement). The envelope echoes the requested rr_id
         *     and exposes ONLY the session name, phase, creation time and the
         *     verification outcome — never user identity or lease holder.
         *     Disambiguation runs BEFORE verification: a single candidate
         *     resolves directly; with multiple candidates exactly one
         *     non-terminal (Active/Disconnected) session wins disambiguation
         *     (the takeover shape) and the predicate then decides verified vs
         *     unverified; every other multiple is ambiguous. Every unverified or
         *     missing outcome withholds all session data (AC-6). Authorized by
         *     the `kubernaut_get_remediation_case` capability SAR; service
         *     accounts are rejected.
         */
        get: operations["getConsoleRemediationCaseWorkspace"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/executions": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List sanitized execution-history summaries
         * @description Returns the permission-scoped execution-history list projection for
         *     the Console Explore executions screen (BR-API-021,
         *     DD-AF-020). Rows project the recorded WorkflowExecution identity,
         *     the immutable workflow snapshot reference from Spec.WorkflowRef
         *     (DD-WORKFLOW-018 — never the legacy status name or the current
         *     catalog), the canonical target identity and the recorded phase.
         *     The workflowId filter stays exact: an invalid filter is rejected,
         *     never broadened to all history. Paging is an opaque forward cursor
         *     with limit and has_more — the CRD list has no honest total, so none
         *     is fabricated, and has_more is conservative. Page drift is
         *     best-effort. The stale state is never emitted (direct K8s reads
         *     are observed-now). Authorized by the
         *     `kubernaut_list_workflow_executions` capability SAR; service
         *     accounts are rejected.
         */
        get: operations["listConsoleWorkflowExecutions"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/executions/{executionID}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one typed workflow execution record
         * @description Returns the exact typed projection for one referenced
         *     WorkflowExecution: the immutable workflow snapshot reference, the
         *     recorded phase, genuine start/completion timestamps and duration,
         *     the canonical target identity, the parent correlation reference
         *     and the sanitized structured failure when one is recorded. The
         *     workflow name comes from the recorded spec snapshot only. No raw
         *     logs, execution bundles, engine configuration, parameters or
         *     credentials are exposed; no retry, select or clear-block action is
         *     implied. Unknown or malformed references fail closed; the resolved
         *     id must equal the requested executionID (exact-identity binding,
         *     never a substitution). Authorized by the
         *     `kubernaut_get_workflow_execution` capability SAR; service
         *     accounts are rejected.
         */
        get: operations["getConsoleWorkflowExecution"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/executions/{executionID}/verification": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read the separately qualified verification/outcome states
         * @description Returns the verification/outcome projection for one referenced
         *     WorkflowExecution, resolving the exact chain
         *     execution -> RemediationRequest -> EffectivenessAssessment by
         *     recorded references only. The lifecycle (EA phase and timeline),
         *     application (RR overall phase and outcome), assessment (EA
         *     component details, reason, completeness), effectiveness (nullable
         *     DataStorage per-correlation score), signal and recovery states are
         *     separately qualified and independently sourced — never merged into
         *     one status, never coerced to defaults, and never aggregated into a
         *     total score. A missing or out-of-scope chain link fails closed
         *     not_found; never another record's verification data. A nil-DS
         *     deployment surfaces the effectiveness dimension as an explicit
         *     missing_fields marker; a runtime DS failure degrades the read to
         *     partial while still serving the K8s-recorded states. Authorized by
         *     the `kubernaut_get_workflow_execution` capability SAR; service
         *     accounts are rejected.
         */
        get: operations["getConsoleExecutionVerification"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/execution-history": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List audit-reconstructed execution-history rows
         * @description Returns the permission-scoped, audit-reconstructed execution-HISTORY
         *     list projection (Milestone C, BR-API-021, BR-AUDIT-005
         *     v2.0). Rows are reconstructed SOLELY from the DataStorage audit
         *     trail (the DS remediation-history executions query, Milestone B):
         *     no live CR state is consulted, and deleted WorkflowExecutions
         *     appear as long as their audit events survive within the effective
         *     window. This is a deliberate SIBLING of the live executions list —
         *     never a query-param mode on it: the envelope source const is
         *     `workflow-execution-history` (the Console renders live and
         *     reconstructed records as separately qualified dimensions and never
         *     merges them), and the authorizing capability is distinct.
         *
         *     **Window honesty (AU-11)**: the response echoes the effective
         *     window bounds actually served (the tier 2 window when no
         *     correlationId is given; no window in correlation mode) and never
         *     implies a total row count — including the DS `events_truncated`
         *     retrieval-cap signal: when true, the page was built from the
         *     newest retained events and must not be read as the complete
         *     in-window population. Paging is the opaque DS continuation
         *     cursor.
         *
         *     **Per-row honesty**: every row carries a completeness enum and a
         *     `missing_fields` array listing each dimension that could not
         *     be reconstructed ("dimension: reason" markers); observed-at
         *     provenance rides on the envelope (`observed_at` is the
         *     time-of-reconstruction, CC7.2 — rows carry no `observed_at`
         *     member). Absent-by-design
         *     dimensions are marked, never fabricated: `current_spec_hash`
         *     always reports "requires live assessment", and
         *     `workflow.action_type` carries its verbatim recorded value
         *     (WorkflowRef.ActionType) and is marked missing only when no
         *     contributing event recorded one. Rows without a reconstructable
         *     execution name cannot be identified by the Console and are skipped
         *     with the page degrading to completeness partial. The DS
         *     per-correlation effectiveness score query is never consulted on
         *     the history lane: a row-qualified score, when the DS
         *     reconstruction row carries one, rides the row's verification
         *     block (cluster-qualified by construction); a withheld or absent
         *     score carries an explicit `effectiveness` missing_fields marker
         *     with the per-case reason instead.
         *
         *     **Fail-closed**: a contradictory event chain is carried as an
         *     explicit per-row `error` (the derived dimensions are withheld,
         *     never best-effort), and a DS reconstruction failure fails the read
         *     closed state-only unavailable.
         *
         *     **Authorization**: the `kubernaut_list_workflow_execution_history`
         *     capability SAR (FedRAMP AC-6; ASVS V4.1 deny-by-default — the live
         *     `kubernaut_list_workflow_executions` capability does NOT open this
         *     route and vice versa); service accounts are rejected.
         */
        get: operations["listConsoleWorkflowExecutionHistory"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/console/execution-history/{executionID}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one audit-reconstructed execution record with its verification dimensions
         * @description Returns the exact audit-reconstructed history row for one
         *     referenced execution: the detail dimensions (workflow snapshot
         *     reference, target identity, phase trajectory, timestamps,
         *     duration, sanitized failure) and the separately qualified
         *     verification dimensions (EA lifecycle, RR application, per-
         *     component assessment, signal/recovery) travel together on one
         *     reconstructed row — the reconstruction is a single DS unit, unlike
         *     the live family whose detail/verification split resolves the K8s
         *     chain per read (Milestone C, BR-API-021, BR-AUDIT-005
         *     v2.0).
         *
         *     **Resolution**: the DS reconstruction route exposes no
         *     execution-id-keyed lookup; the id is resolved against the windowed
         *     DS list (bounded scan) by exact execution-name match, newest row
         *     winning when several reconstructions share the name
         *     (cross-namespace namesakes). An id absent from the effective
         *     reconstruction window fails closed not_found — never a
         *     substitution and never a fabricated row. A scan that cannot prove
         *     absence fails closed unavailable instead (503-family): a truncated
         *     retrieval, or identity-evidence loss (any in-scope chain skipped
         *     WFE-family events whose payload could not be accepted — the
         *     unread events may carry the requested execution). An unscoped,
         *     partially scoped, or cluster-and-namespace-only match served from
         *     such a scan carries an explicit `selection` missing_fields marker
         *     and degrades to partial — the newest-match claim cannot be upheld
         *     (a same-name, same-cluster, same-namespace reconstruction can exist
         *     under a different correlation); only a FULLY qualified read
         *     (correlationId AND clusterId AND namespace) pins the row identity
         *     and needs no disclosure.
         *
         *     **Effectiveness dimension**: rides the DS reconstruction row: a
         *     row-qualified score, derived from exactly the row's
         *     provenance-qualified component evidence, is attached verbatim —
         *     cluster-qualified by construction, so the lanes F3/F4
         *     cross-cluster/window pollution concern is structurally resolved.
         *     The per-correlation DS score query is NEVER consulted on the
         *     history lane, so no score-seam failure can degrade this read. A
         *     withheld or absent score carries an explicit `effectiveness`
         *     missing_fields marker with the per-case reason (mirrored on the
         *     detail envelope; an AF defense-in-depth fallback marker fires
         *     only against a DS deployment that neither attaches nor marks the
         *     dimension); the LIVE verification read keeps its own
         *     effectiveness seam. Never a fabricated score.
         *
         *     **Per-row honesty**: observed_at is the time-of-reconstruction
         *     (CC7.2 provenance); every unreconstructed dimension is carried as
         *     a "dimension: reason" missing_fields marker (current_spec_hash
         *     always requires live assessment); a contradictory event chain is
         *     carried verbatim as the row error and degrades the read to state
         *     partial; the recorded free-text failure message is never surfaced
         *     (redaction).
         *
         *     **Authorization**: the `kubernaut_get_workflow_execution_history`
         *     capability SAR (FedRAMP AC-6; ASVS V4.1 deny-by-default — the live
         *     `kubernaut_get_workflow_execution` capability does NOT open this
         *     route and vice versa); service accounts are rejected.
         */
        get: operations["getConsoleWorkflowExecutionHistory"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        AgentCard: {
            name: string;
            description?: string;
            /** Format: uri */
            url: string;
            version: string;
            /** @description A2A protocol version supported */
            protocolVersion: string;
            skills: components["schemas"]["AgentSkill"][];
            authentication: {
                schemes?: {
                    scheme?: string;
                }[];
            };
            capabilities: {
                streaming?: boolean;
                pushNotifications?: boolean;
                stateTransitionHistory?: boolean;
            };
            provider?: {
                organization?: string;
            };
        };
        AgentSkill: {
            id: string;
            name: string;
            description?: string;
        };
        BackendIncarnationContract: {
            /** @description Opaque canonical lowercase UUIDv4 stable for one API Frontend process. */
            backend_incarnation: string;
        };
        JsonRpcRequest: {
            /** @constant */
            jsonrpc: "2.0";
            id?: string | number;
            method: string;
            params?: {
                [key: string]: unknown;
            };
        };
        JsonRpcResponse: {
            /** @constant */
            jsonrpc: "2.0";
            id?: string | number;
            result?: {
                [key: string]: unknown;
            };
            error?: {
                code?: number;
                message?: string;
                data?: unknown;
            };
        };
        StatusSubscribeParams: {
            /** @description RemediationRequest id to subscribe to */
            rr_id: string;
        };
        StatusSubscribeRequest: {
            /** @constant */
            jsonrpc: "2.0";
            /** @description Client request id, string or integer (null-tolerant JSON-RPC ids are deliberately excluded, matching JsonRpcRequest). The error envelope echoes this id byte-for-byte on the wire (PR #2887); an absent id is echoed as null. The backend keeps it as raw bytes, so large integers survive the round-trip intact. Clients that parse JSON numbers as IEEE doubles must read the echoed id as raw text to preserve values above 2^53. */
            id?: string | number;
            /** @constant */
            method: "status/subscribe";
            params: components["schemas"]["StatusSubscribeParams"];
        };
        StatusUpdateParams: {
            /** @description The subscribed RemediationRequest id (never empty — the subscribe request rejects an empty rr_id) */
            rr_id: string;
            /** @description The RemediationRequest status.overallPhase value (RemediationPhase vocabulary, per DD-AF-008). Deliberately not enumerated: the vocabulary lives on the CRD and evolves independently of this spec. */
            phase: string;
            /**
             * Format: date-time
             * @description RFC3339 UTC emission time
             */
            timestamp: string;
            /** @description true on the terminal update; the stream closes after it */
            final: boolean;
            /** @description Per-phase context (open record): members and value types vary by phase and are documented per-phase in DD-AF-008; all values are server-sourced, never client-supplied. */
            metadata?: {
                [key: string]: unknown;
            };
        };
        /** @description SSE payload of `event: status/update` — a JSON-RPC 2.0 notification envelope with no id. */
        StatusUpdateFrame: {
            /** @constant */
            jsonrpc: "2.0";
            /** @constant */
            method: "status/update";
            params: components["schemas"]["StatusUpdateParams"];
        };
        StatusClosingParams: {
            /** @description Why the stream is closing. Free-form; the only current emission value is token_expiry (the deadline pre-warning, DD-AF-008). */
            reason: string;
            /** @description true when the client should reconnect. Always true today: the only emission is the token-deadline pre-warning (reason token_expiry); false is reserved for future non-reconnectable closes. */
            reconnect: boolean;
        };
        /** @description SSE payload of `event: status/closing` — a JSON-RPC 2.0 notification envelope with no id. */
        StatusClosingFrame: {
            /** @constant */
            jsonrpc: "2.0";
            /** @constant */
            method: "status/closing";
            params: components["schemas"]["StatusClosingParams"];
        };
        /**
         * @description Server-emitted projection state. `loading` is a Console client state
         *     and is never emitted by API Frontend. The wire contract exposes no
         *     count, total, reload, or snapshot metadata. Successful and empty pages
         *     include the time observed and bounded freshness state for that read;
         *     these fields do not provide a cross-request snapshot or synchronization
         *     watermark. `stale` remains in the shared state vocabulary for qualified
         *     backends; a freshness value does not change the read state by itself.
         * @enum {string}
         */
        ConsoleReadState: "success" | "empty" | "partial" | "stale" | "unavailable" | "forbidden" | "not_found";
        ConsoleStateEnvelope: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            /** @description Safe generic message without source or target details */
            message: string;
        };
        AuditLifecycleActor: {
            /**
             * @description human means name is the real acting user identity (actor_type user); service is any service identity.
             * @enum {string}
             */
            kind: "service" | "human";
            /** @description actor_id (service identity or acting user identity) */
            name: string;
        };
        AuditLifecycleEvent: {
            /** @description Event UUID (ADR-034 event_id) */
            id: string;
            /** @description Schema version of the source audit event */
            version: string;
            /**
             * Format: date-time
             * @description Event timestamp, RFC3339 UTC
             */
            time: string;
            /**
             * @description Lifecycle phase from the canonical audit phase vocabulary
             * @enum {string}
             */
            phase: "Signal Processing" | "Triage" | "RR Creation" | "Investigation" | "Workflow Discovery" | "Approval" | "Execution" | "Effectiveness" | "Other";
            /** @description Domain-level event category (ADR-034) */
            category: string;
            /** @description Event type identifier (e.g. gateway.signal.received) */
            type: string;
            /** @description Action performed (ADR-034) */
            action: string;
            /** @description Event outcome (success/failure/...) */
            outcome: string;
            actor: components["schemas"]["AuditLifecycleActor"];
            /** @description Per-event human attribution (AU-3) from typed payload lineage (acting_user/created_by/delegated_user); empty when the event has no recorded acting human. */
            acting_user?: string;
            /** @description Identity that initiated the recorded flow, when recorded */
            initiator?: string;
            /** @description Human a delegated decision was made on behalf of, when recorded */
            reviewer?: string;
            /** @description Sanitized recorded decision/failure rationale; truncated with an explicit marker when longer than 512 characters. */
            reason?: string;
            /** @description Sanitized policy provenance reference (e.g. approval policy hash) */
            policy_ref?: string;
            /** @description Related resource identity (kind/name) when recorded */
            resource?: string;
            severity?: string;
            cluster_id?: string;
            namespace?: string;
            /** @description Event is under legal hold (AU-9) */
            legal_hold: boolean;
            /** @description Per-event retention override in days (AU-11) */
            retention_days?: number;
            /** @description Sanitized follow-up question text; present only on apifrontend.followup.* events (BR-INTERACTIVE-012). */
            question?: string;
            /** @description Sanitized follow-up answer text; present only on apifrontend.followup.answer_delivered events. */
            answer?: string;
            /** @description As-of-terminal timestamp labeling the recorded context the answer/refusal came from. */
            context_as_of?: string;
            /** @description The follow-up MCP session linking records for an authorized transcript projection. */
            mcp_session_id?: string;
            /** @description The remediation's terminal phase at follow-up session initialize time. */
            terminal_phase?: string;
            /** @description The principal a follow-up refusal addressed. */
            bound_principal?: string;
            /** @description The caller-supplied rr_id refused verification on a follow-up binding-mismatch refusal. */
            requested_rr_id?: string;
            /** @description Request-scoped correlation id a follow-up denial row is queryable under. */
            refusal_correlation?: string;
            /** @description Per-exchange correlation id pairing one follow-up query_received with its at-most-one outcome. Non-redactable opaque server-generated metadata; empty on lifecycle events, pre-acceptance refusals and pre-upgrade rows (legacy shape, never corruption). */
            followup_exchange_id?: string;
        };
        AuditLifecycleRetention: {
            /** @description Minimum per-event retention across the returned page (AU-11) */
            min_retention_days?: number;
            /** @description Any event on the returned page is under legal hold */
            has_legal_hold: boolean;
        };
        /**
         * @description Opaque server-issued forward continuation token — the bare decimal
         *     next-page offset (e.g. "50"). Pass a previous page's next_cursor
         *     back unchanged; tokens are never prefixed.
         * @example 50
         */
        AuditLifecycleCursor: string;
        AuditLifecyclePaging: {
            /** @description Total events matching the correlation query */
            total: number;
            /** @description Effective page size used to build this page, including the server default (50) when the limit parameter was omitted (ratified contract — echo of the applied limit, not of the requested one) */
            limit: number;
            /** @description Informational; next_cursor is the only forward mechanism */
            offset: number;
            /** @description More pages exist beyond this one */
            has_more: boolean;
            next_cursor?: components["schemas"]["AuditLifecycleCursor"];
        };
        AuditLifecyclePage: {
            /** @constant */
            apiVersion: "console.kubernaut.ai/v1";
            /** @constant */
            kind: "AuditLifecycleList";
            state: components["schemas"]["ConsoleReadState"];
            /** @description The correlation ID this read was scoped to, echoed for verification */
            correlation_id: string;
            /** @description Derived remediation case ID (defaults to the correlation ID) */
            case_id: string;
            /**
             * @description partial while more pages exist — a single page never implies completeness
             * @enum {string}
             */
            completeness: "complete" | "partial";
            /** @description True when this page was truncated by the paging limit */
            truncated: boolean;
            retention: components["schemas"]["AuditLifecycleRetention"];
            paging: components["schemas"]["AuditLifecyclePaging"];
            events: components["schemas"]["AuditLifecycleEvent"][];
        };
        /** @description Typed structured content per kind; a client unable to render a payload shape degrades to the sibling `text` field, never fails. */
        SessionEventPayload: {
            /** @description Tool name (tool_call/tool_result kinds) */
            tool_name?: string;
            /** @description Tool call arguments as recorded (tool_call kind) */
            tool_args?: {
                [key: string]: unknown;
            };
            /** @description Tool result as recorded, already trimmed at storage when oversized (tool_result kind) */
            tool_result?: string | {
                [key: string]: unknown;
            };
            /** @description RCA causal-chain entries (decision kind; summary-shaped message payloads) */
            causal_chain?: string[];
            /** @description Number of tool calls backing a summary (decision; summary-shaped message payloads) */
            tool_calls_count?: number;
            /** @description Candidate workflows surfaced with a decision */
            workflow_options?: {
                name: string;
                confidence?: number;
                description?: string;
            }[];
            /** @description Durable lightweight approval reference marker, derived projection-side from the stored decision structure (the recorded present_decision function call), consistent with the deterministic message_id derivation model. A reference marker only: the approval card, its payload and its action surface are never part of this transcript (RAR-08 independent approval journey, NAV-04 approval-only routes) */
            approval_ref?: string;
        };
        /** @description A previously served `message_id` (the oldest event of a prior page of the same session), echoed back verbatim as the backward-paging cursor. Wire-shaped for machine validation (FedRAMP SI-10); clients must not parse it for meaning — see SessionEvent.message_id for the composite contract, which stays fully opaque. */
        TranscriptCursor: string;
        SessionEvent: {
            /** @description Server-assigned deterministic composite of invocation_id, event timestamp and per-invocation sequence. Stable across reads and restarts of the process-bound store, always present, opaque; clients must not parse it. Internal storage-assigned event IDs never cross the wire. */
            message_id: string;
            /** @description The invocation (turn) this event belongs to */
            invocation_id: string;
            /** @description Event author as recorded (e.g. user, model, service identity) */
            author: string;
            /**
             * Format: date-time
             * @description Event timestamp, RFC3339 UTC
             */
            time: string;
            /** @description Open kind string. Documented values: message, reasoning, tool_call, tool_result, decision. Clients must render unknown kinds as opaque generic messages, never drop them. */
            kind: string;
            /** @description Always-present degraded text rendering of the event */
            text: string;
            payload?: components["schemas"]["SessionEventPayload"];
        };
        SessionTranscriptPage: {
            /** @constant */
            apiVersion: "console.kubernaut.ai/v1";
            /** @constant */
            kind: "SessionTranscriptList";
            state: components["schemas"]["ConsoleReadState"];
            /** @description The session ID this read was scoped to, echoed for verification */
            session_id: string;
            /**
             * @description truncated while older floor-passing events remain below this page; continue the walk with cursor set to the page's oldest message_id until complete. complete when no older floor-passing events remain (a walk legitimately reaching the after floor or the bottom of the store serves state=empty, complete). Non-projecting stored entries never strand the walk: state-only entries occupy no window slot, and a window that would hold only non-projecting entries collapses to the last projectable one — a page never serves an empty truncated body. All-nil-parts entries are floor-passing events that count as remaining, so a page sitting above a region of only non-projecting entries is truncated and the walk continues; a bounded region holding nothing projectable anywhere collapses to an honest empty complete page (no continuation key exists, the walk ends). Never-emitted state subset for this read: loading (client-only), partial and stale.
             * @enum {string}
             */
            completeness: "complete" | "truncated";
            events: components["schemas"]["SessionEvent"][];
        };
        ManagedScope: {
            included: boolean;
            /** @enum {string} */
            resource_label: "true" | "false" | "absent" | "invalid";
            /** @enum {string} */
            namespace_label: "true" | "false" | "absent" | "invalid";
            /** @enum {string} */
            source: "resource-label" | "namespace-label" | "none" | "unavailable";
            cluster_scoped: boolean;
        };
        ManagedResource: {
            id: string;
            cluster_id: string;
            group: string;
            version: string;
            kind: string;
            namespace?: string;
            name: string;
            scope: components["schemas"]["ManagedScope"];
        };
        ManagedResourcePage: {
            state: components["schemas"]["ConsoleReadState"];
            /**
             * Format: date-time
             * @description Time at which this page was observed by the backend read
             */
            observed_at: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /** @enum {string} */
            completeness: "complete" | "partial";
            items?: components["schemas"]["ManagedResource"][];
            next_cursor?: string;
        };
        /**
         * @description Registry identity and classification only (DD-AF-020).
         *     Operational health, provider, Kubernetes version, node count,
         *     last-seen and remediation state are never exposed or inferred; they
         *     are listed as explicitly unassessed in missing_fields. Internal
         *     registry fields (MCP endpoints, tool prefixes, registration
         *     namespace, arbitrary labels) are never returned.
         */
        ConsoleClusterRecord: {
            cluster_id: string;
            /** @description Cluster business classification from the registry's environment label; null (and listed in missing_fields) when the label is absent — never coerced to a default */
            classification: string | null;
            /** @description Explicitly absent or unassessed fields; the detail read always records the out-of-scope operational set as unassessed */
            missing_fields: ("classification" | "provider" | "kubernetes_version" | "node_count" | "last_seen" | "health")[];
        };
        ConsoleClusterListPage: {
            state: components["schemas"]["ConsoleReadState"];
            /**
             * @description Provenance string rendered verbatim by the Console
             * @constant
             */
            source: "fleet-cluster-registry";
            /**
             * Format: date-time
             * @description Time at which this projection was observed by the backend read
             */
            observed_at: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /**
             * @description The registry snapshot is all-or-nothing; a registry that has not completed sync fails closed and is never served as partial or empty
             * @enum {string}
             */
            completeness: "complete" | "partial";
            /** @constant */
            topology: "fleet";
            items?: components["schemas"]["ConsoleClusterRecord"][];
        };
        ConsoleClusterDetail: {
            state: components["schemas"]["ConsoleReadState"];
            /** @constant */
            source: "fleet-cluster-registry";
            /** Format: date-time */
            observed_at: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /** @enum {string} */
            completeness: "complete" | "partial";
            /** @constant */
            topology: "fleet";
            cluster: components["schemas"]["ConsoleClusterRecord"];
        };
        /** @description RR-spec-sourced alert scope of one list row; never inferred from the target */
        ConsoleRemediationCaseAlertSummary: {
            signal_name: string;
            severity?: string;
            /** @description No maxLength — spec.signalType carries no CRD limit */
            signal_type?: string;
        };
        /** @description One sanitized remediation-case list row */
        ConsoleRemediationCaseSummary: {
            /** @description Remediation request name (the case identity) */
            id: string;
            namespace: string;
            name: string;
            /** @enum {string} */
            phase?: "Pending" | "Processing" | "Analyzing" | "AwaitingApproval" | "Executing" | "Verifying" | "Blocked" | "Cancelling" | "Completed" | "Failed" | "TimedOut" | "Skipped" | "Cancelled";
            /** @description Target resource kind; no maxLength — the CRD's ResourceIdentifier carries none */
            kind?: string;
            /** @description Composed Kind/Name target display; no maxLength — composed from unbounded CRD fields */
            target?: string;
            alert: components["schemas"]["ConsoleRemediationCaseAlertSummary"];
            /** Format: date-time */
            started_at?: string;
            /** Format: date-time */
            completed_at?: string;
        };
        /** @description Honest paging block; no fabricated total (the CRD list has none) */
        ConsoleRemediationCasePaging: {
            /** @description Effective page size used to build this page, including the server default (50) when the limit parameter was omitted (ratified contract — echo of the applied limit, not of the requested one) */
            limit: number;
            /** @description Server-issued continuation; always advances at least one row past the served page */
            next_cursor?: string;
            /** @description Conservative — true whenever the page is full and further-row existence is unknown */
            has_more: boolean;
        };
        ConsoleRemediationCaseListPage: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "remediation-request";
            /** Format: date-time */
            observed_at: string;
            /** @enum {string} */
            completeness: "complete" | "partial";
            cases: components["schemas"]["ConsoleRemediationCaseSummary"][];
            paging: components["schemas"]["ConsoleRemediationCasePaging"];
        };
        /** @description Full RR-spec-sourced alert scope; a target-only RR yields an empty scope with provenance, never an inference */
        ConsoleRemediationCaseAlertScope: {
            signal_name: string;
            severity?: string;
            /** @description No maxLength — spec.signalType carries no CRD limit */
            signal_type?: string;
            signal_source?: string;
            signal_fingerprint?: string;
            signal_labels?: {
                [key: string]: string;
            };
        };
        /** @description Sanitized target resource identity; no length limits — the CRD's ResourceIdentifier fields carry none (same policy as signal_type) */
        ConsoleRemediationCaseTarget: {
            kind?: string;
            name?: string;
            namespace?: string;
            api_version?: string;
        };
        ConsoleRemediationCaseSpec: {
            /** @description Target resource kind; no maxLength — the CRD's ResourceIdentifier carries none */
            kind?: string;
            target: components["schemas"]["ConsoleRemediationCaseTarget"];
            /** @description Enum-bound in the CRD (kubernetes;aws;azure;gcp;datadog) */
            target_type?: string;
            /** @description CRD-bounded (kubebuilder MaxLength=253) */
            cluster_id?: string;
            alert: components["schemas"]["ConsoleRemediationCaseAlertScope"];
            /** Format: date-time */
            firing_time?: string;
            /** Format: date-time */
            received_time?: string;
        };
        ConsoleRemediationCasePhaseProgress: {
            /** Format: date-time */
            processing_start_time?: string;
            /** Format: date-time */
            analyzing_start_time?: string;
            /** Format: date-time */
            executing_start_time?: string;
            /** Format: date-time */
            verification_deadline?: string;
        };
        ConsoleRemediationCaseCondition: {
            type: string;
            status: string;
            reason?: string;
            message?: string;
            /** Format: date-time */
            last_transition_time?: string;
        };
        ConsoleRemediationCaseCompletionStatus: {
            outcome?: string;
            failure_phase?: string;
            failure_reason?: string;
            requires_manual_review?: boolean;
            timeout_phase?: string;
        };
        ConsoleRemediationCaseLifecycle: {
            /** @enum {string} */
            overall_phase?: "Pending" | "Processing" | "Analyzing" | "AwaitingApproval" | "Executing" | "Verifying" | "Blocked" | "Cancelling" | "Completed" | "Failed" | "TimedOut" | "Skipped" | "Cancelled";
            phase_progress: components["schemas"]["ConsoleRemediationCasePhaseProgress"];
            conditions: components["schemas"]["ConsoleRemediationCaseCondition"][];
            /** Format: date-time */
            started_at?: string;
            /** Format: date-time */
            completed_at?: string;
            completion_status: components["schemas"]["ConsoleRemediationCaseCompletionStatus"];
        };
        /** @description Mutation attribution only (last modifier, BR-AUTH-001); claims nothing about recorded decision history broadly */
        ConsoleRemediationCaseOperatorAudit: {
            last_modified_by?: string;
            /** Format: date-time */
            last_modified_at?: string;
        };
        /**
         * @description Bounded DataStorage correlation enrichment projection (200-event
         *     cap). The join is scoped by correlation id (the RR name) and the
         *     RR's namespace: events carrying a different namespace are another
         *     RR's and are excluded. DataStorage records no object UID on
         *     events, so this projection never claims UID-level attribution.
         */
        ConsoleRemediationCaseAuditRecorded: {
            initiator?: string;
            acting_users: string[];
            truncated: boolean;
        };
        ConsoleRemediationCaseAttribution: {
            /** @description The typed mutation-audit record, or null — the explicit not-recorded marker (also listed in not_recorded) */
            operator_audit: components["schemas"]["ConsoleRemediationCaseOperatorAudit"] | null;
            audit_recorded?: components["schemas"]["ConsoleRemediationCaseAuditRecorded"];
            /** @description Explicit not-recorded markers — operator_audit when no operator mutation is recorded; audit_recorded when the DataStorage attribution enrichment is not configured (nil-DS deployment) */
            not_recorded?: ("operator_audit" | "audit_recorded")[];
        };
        ConsoleRemediationCaseRecord: {
            /** @description Equals the requested rr_id (exact-identity binding) */
            id: string;
            namespace: string;
            name: string;
            spec: components["schemas"]["ConsoleRemediationCaseSpec"];
            lifecycle: components["schemas"]["ConsoleRemediationCaseLifecycle"];
            attribution: components["schemas"]["ConsoleRemediationCaseAttribution"];
        };
        /**
         * @description Typed exact-reference response envelope. state and completeness
         *     only ever appear as the pairs (success, complete) or (partial,
         *     partial) — completeness=partial is emitted only together with
         *     state=partial (the degraded DS attribution enrichment); the
         *     conditional constraints below enforce that coupling.
         */
        ConsoleRemediationCaseDetail: components["schemas"]["ConsoleRemediationCaseDetailBase"] & (components["schemas"]["ConsoleRemediationCaseDetailSuccess"] | components["schemas"]["ConsoleRemediationCaseDetailPartial"]);
        ConsoleRemediationCaseDetailBase: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "remediation-request";
            /** Format: date-time */
            observed_at: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /** @enum {string} */
            completeness: "complete" | "partial";
            case: components["schemas"]["ConsoleRemediationCaseRecord"];
        };
        /** @description The success pair — completeness is complete */
        ConsoleRemediationCaseDetailSuccess: {
            /** @enum {string} */
            state: "success";
            /** @enum {string} */
            completeness: "complete";
        };
        /** @description The partial pair — a degraded DS attribution enrichment */
        ConsoleRemediationCaseDetailPartial: {
            /** @enum {string} */
            state: "partial";
            /** @enum {string} */
            completeness: "partial";
        };
        /** @description Documented allowlist only — session name, phase and creation time, present only when the verification outcome is verified. Never user identity (JWT sub/groups), never the lease holder */
        ConsoleRemediationWorkspaceRecord: {
            session_name: string;
            phase?: string;
            /** Format: date-time */
            created_at?: string;
        };
        /**
         * @description Workspace relationship envelope. The verification outcome
         *     (verified, unverified or missing) is ALWAYS carried on a
         *     successful read; the workspace record (session name, phase,
         *     creation time) is present if and only if the outcome is verified
         *     — unverified and missing withhold all session data (AC-6). The
         *     conditional constraints below enforce that coupling.
         */
        ConsoleRemediationCaseWorkspaceDetail: components["schemas"]["ConsoleRemediationCaseWorkspaceBase"] & (components["schemas"]["ConsoleRemediationCaseWorkspaceVerified"] | components["schemas"]["ConsoleRemediationCaseWorkspaceWithheld"]);
        ConsoleRemediationCaseWorkspaceBase: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "remediation-request";
            /** Format: date-time */
            observed_at: string;
            /** @description Echoes the requested rr_id (exact-identity binding) */
            rr_id: string;
            verification: {
                /** @enum {string} */
                outcome: "verified" | "unverified" | "missing";
                method: string;
            };
            workspace?: components["schemas"]["ConsoleRemediationWorkspaceRecord"];
        };
        /** @description The verified branch — the workspace record is REQUIRED */
        ConsoleRemediationCaseWorkspaceVerified: {
            verification: {
                /** @enum {string} */
                outcome: "verified";
            };
            workspace: components["schemas"]["ConsoleRemediationWorkspaceRecord"];
        };
        /** @description The unverified/missing branch — all session data is withheld */
        ConsoleRemediationCaseWorkspaceWithheld: {
            verification: {
                /** @enum {string} */
                outcome: "unverified" | "missing";
            };
        };
        /**
         * @description Immutable recorded workflow snapshot reference (Spec.WorkflowRef,
         *     DD-WORKFLOW-018). Identity only — no execution bundle, engine
         *     configuration, parameters or credentials are projected.
         */
        ConsoleExecutionWorkflowRef: {
            /** @description Catalog content-hash id recorded at selection time; no maxLength — the CRD's WorkflowSnapshot carries none */
            workflow_id: string;
            /** @description No maxLength — the CRD's WorkflowSnapshot carries none */
            workflow_name: string;
            /** @description No maxLength — the CRD's WorkflowSnapshot carries none */
            action_type: string;
            /** @description No maxLength — the CRD's WorkflowSnapshot carries none */
            version: string;
        };
        /** @description Recorded target identity of the execution */
        ConsoleExecutionTarget: {
            /** @description Canonical target resource identity, recorded verbatim at creation; no maxLength — the CRD pattern composes unbounded kind/name parts */
            resource: string;
            /** @description Recorded execution cluster; empty means the local hub cluster; no maxLength — the CRD carries none */
            cluster_id?: string;
        };
        /** @description One sanitized execution-history list row */
        ConsoleExecutionSummary: {
            /** @description WorkflowExecution name (the execution identity) */
            id: string;
            namespace: string;
            workflow: components["schemas"]["ConsoleExecutionWorkflowRef"];
            target: components["schemas"]["ConsoleExecutionTarget"];
            /**
             * @description Recorded lifecycle state (the CRD phase vocabulary)
             * @enum {string}
             */
            phase?: "Pending" | "Running" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            /** @description Parent RemediationRequest name recorded at creation */
            correlation_id?: string;
            /** Format: date-time */
            created_at?: string;
            /** Format: date-time */
            started_at?: string;
            /** Format: date-time */
            completed_at?: string;
        };
        /** @description Honest paging block; no fabricated total (the CRD list has none) */
        ConsoleExecutionPaging: {
            /** @description Effective page size used to build this page, including the server default (100) when the limit parameter was omitted (ratified contract — echo of the applied limit, not of the requested one) */
            limit: number;
            /** @description Server-issued continuation; always advances at least one row past the served page */
            next_cursor?: string;
            /** @description Conservative — true whenever the page is full and further-row existence is unknown */
            has_more: boolean;
        };
        ConsoleExecutionListPage: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "workflow-execution";
            /** Format: date-time */
            observed_at: string;
            /** @description Per-page observation marker (observed-now direct K8s reads); does not imply a snapshot across pages */
            freshness: {
                /** @enum {string} */
                state: "fresh" | "stale";
                /** Format: date-time */
                as_of: string;
            };
            /** @enum {string} */
            completeness: "complete" | "partial";
            executions: components["schemas"]["ConsoleExecutionSummary"][];
            paging: components["schemas"]["ConsoleExecutionPaging"];
        };
        /**
         * @description Sanitized structured failure projection (DD-CONTRACT-001 v1.3
         *     classification fields only — never raw logs, bundle contents,
         *     credentials, or the controller's free-text failure message, which
         *     can carry raw step output).
         */
        ConsoleExecutionFailure: {
            /** @enum {string} */
            reason: "OOMKilled" | "DeadlineExceeded" | "Forbidden" | "ResourceExhausted" | "ConfigurationError" | "ImagePullBackOff" | "TaskFailed" | "UnsupportedEngine" | "Unknown" | "Deduplicated";
            failed_task?: string;
            failed_step?: string;
            /** @description true = the workflow ran and failed; false = pre-execution failure (always serialized — false is a recorded classification, not an unknown) */
            was_execution_failure: boolean;
        };
        /** @description Exact typed execution record */
        ConsoleExecutionRecord: {
            id: string;
            namespace: string;
            workflow: components["schemas"]["ConsoleExecutionWorkflowRef"];
            target: components["schemas"]["ConsoleExecutionTarget"];
            /** @enum {string} */
            phase?: "Pending" | "Running" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            correlation_id?: string;
            /** Format: date-time */
            created_at?: string;
            /** Format: date-time */
            started_at?: string;
            /** Format: date-time */
            completed_at?: string;
            /** @description Recorded execution duration (Go duration string) */
            duration?: string;
            failure?: components["schemas"]["ConsoleExecutionFailure"];
        };
        ConsoleExecutionDetail: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "workflow-execution";
            /** Format: date-time */
            observed_at: string;
            freshness: {
                /** @enum {string} */
                state: "fresh" | "stale";
                /** Format: date-time */
                as_of: string;
            };
            /** @enum {string} */
            completeness: "complete" | "partial";
            execution: components["schemas"]["ConsoleExecutionRecord"];
        };
        /** @description EA-recorded lifecycle state, preserved verbatim */
        ConsoleExecutionVerificationLifecycle: {
            /** @enum {string} */
            phase: "Pending" | "WaitingForPropagation" | "Stabilizing" | "Assessing" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            /** @enum {string} */
            assessment_reason?: "Full" | "Partial" | "NoExecution" | "MetricsTimedOut" | "Expired" | "SpecDrift" | "AlertDecayTimeout" | "Unrecoverable";
            /** Format: date-time */
            completed_at?: string;
            /** Format: date-time */
            validity_deadline?: string;
        };
        /** @description RR-recorded application state; execution completion never implies application or recovery */
        ConsoleExecutionApplication: {
            overall_phase?: string;
            /** @enum {string} */
            outcome?: "Remediated" | "NoActionRequired" | "ManualReviewRequired" | "VerificationTimedOut" | "Inconclusive" | "DryRun";
        };
        /** @description One independently supplied assessment component; the score is omitted when the component was not assessed OR when the recorded value is outside the published 0-1 range (assessed but unrepresentable, never clamped) */
        ConsoleExecutionComponentScore: {
            assessed: boolean;
            /** @description Recorded component score; absent when the component was not assessed or the recorded value is outside the 0-1 range */
            score?: number;
        };
        /** @description Recorded spec-hash comparison data, exposed verbatim; the API never computes drift */
        ConsoleExecutionHashComponent: {
            computed: boolean;
            post_remediation_spec_hash?: string;
            current_spec_hash?: string;
        };
        /** @description EA component details; per-component scores only — no total is computed or carried */
        ConsoleExecutionAssessmentComponents: {
            health: components["schemas"]["ConsoleExecutionComponentScore"];
            hash: components["schemas"]["ConsoleExecutionHashComponent"];
            alert: components["schemas"]["ConsoleExecutionComponentScore"];
            metrics: components["schemas"]["ConsoleExecutionComponentScore"];
        };
        /** @description Separately qualified assessment state */
        ConsoleExecutionAssessment: {
            /** @enum {string} */
            assessment_reason?: "Full" | "Partial" | "NoExecution" | "MetricsTimedOut" | "Expired" | "SpecDrift" | "AlertDecayTimeout" | "Unrecoverable";
            components: components["schemas"]["ConsoleExecutionAssessmentComponents"];
        };
        /**
         * @description Separately qualified DataStorage effectiveness state (DD-017
         *     v2.1). On the live verification read this is the per-correlation
         *     DS projection (present only when the DS seam produced one; a
         *     nil-DS deployment surfaces the absence through missing_fields —
         *     nullable DS effectiveness); on a history reconstruction it is the
         *     row-qualified score riding the DS reconstruction row,
         *     present only when the row carried one.
         */
        ConsoleExecutionEffectiveness: {
            /**
             * @description Weighted DS effectiveness score; explicit null when DS has no
             *     component scores (OpenAPI 3.1 union type). SpecDrift exception:
             *     a SpecDrift assessment completion with no scored components
             *     yields a RECORDED 0, not null — attribution-invalid drift data
             *     (DD-EM-002 v1.1), never missing data.
             */
            score: number | null;
            assessment_status?: string;
            /** Format: date-time */
            computed_at?: string;
        };
        /** @description Sanitized EA target identity */
        ConsoleVerificationTargetRef: {
            kind?: string;
            name?: string;
            namespace?: string;
            api_version?: string;
        };
        /**
         * @description Separately qualified verification/outcome projection. The lifecycle,
         *     application, assessment and effectiveness states are independently
         *     sourced and never merged into one status or aggregated into a
         *     total.
         */
        ConsoleExecutionVerificationRecord: {
            /** @description Echoes the requested execution id (exact-identity binding) */
            execution_id: string;
            correlation_id: string;
            lifecycle: components["schemas"]["ConsoleExecutionVerificationLifecycle"];
            application: components["schemas"]["ConsoleExecutionApplication"];
            assessment: components["schemas"]["ConsoleExecutionAssessment"];
            effectiveness?: components["schemas"]["ConsoleExecutionEffectiveness"];
            /** @description Independently supplied signal (alert resolution) state from the EA's own alert component */
            signal: components["schemas"]["ConsoleExecutionComponentScore"];
            /** @description Independently supplied recovery (health) state from the EA's own health component */
            recovery: components["schemas"]["ConsoleExecutionComponentScore"];
            signal_target?: components["schemas"]["ConsoleVerificationTargetRef"];
            remediation_target?: components["schemas"]["ConsoleVerificationTargetRef"];
        };
        ConsoleExecutionVerificationDetail: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "workflow-execution";
            /** Format: date-time */
            observed_at: string;
            /** @enum {string} */
            completeness: "complete" | "partial";
            /** @description Explicit absence markers for degraded-optional dimensions (e.g. effectiveness in a nil-DS deployment) */
            missing_fields?: string[];
            /** @description Echoes the requested execution id (exact-identity binding) */
            execution_id: string;
            verification: components["schemas"]["ConsoleExecutionVerificationRecord"];
        };
        /**
         * @description The window bounds actually served (AU-11 window honesty): the
         *     bounds of what was reconstructed, paired with the opaque
         *     continuation cursor for the rest — never an implied total. In
         *     correlation mode no window is applied (applied=false, since/until
         *     omitted).
         */
        ConsoleExecutionHistoryWindow: {
            /** @description Tier 1 window bound as served (Go duration string) */
            tier1_window: string;
            /** @description Tier 2 window bound as served (Go duration string) */
            tier2_window: string;
            /** @description The window actually applied to the LIST query (the tier 2 window); never applied in correlation mode */
            effective_window: string;
            applied: boolean;
            /**
             * @description Propagated DS retrieval-cap signal:
             *     true when the audit-event query reached its retrieval cap —
             *     the page was built from the newest retained events and must
             *     not be read as the complete in-window population (AU-11
             *     paging honesty).
             */
            events_truncated: boolean;
            /**
             * @description Propagated DS identity-evidence-loss signal (C7 round 2):
             *     true when any in-scope chain skipped WFE-family events whose
             *     payload could not be accepted — the unread events may carry an
             *     execution identity this scan cannot see, so absence claims and
             *     newest-match selections over the population are uncertain.
             */
            identity_loss: boolean;
            /**
             * Format: date-time
             * @description Lower bound (inclusive) of the applied window; absent in correlation mode
             */
            since?: string;
            /**
             * Format: date-time
             * @description Upper bound (exclusive) of the applied window; absent in correlation mode
             */
            until?: string;
        };
        /** @description Honest history paging block echoing the effective page size and the opaque DS continuation; no fabricated total (AU-11) */
        ConsoleExecutionHistoryPaging: {
            /** @description Effective page size used by the reconstruction query, including the DS default (50) when the limit parameter was omitted */
            limit: number;
            /** @description Opaque server-issued DS continuation; present when more rows exist within the served window */
            next_cursor?: string;
            has_more: boolean;
        };
        /**
         * @description Reconstructed workflow snapshot reference. Every member is
         *     optional and carried verbatim from the audit events; no member is
         *     fabricated. action_type is carried verbatim when a
         *     workflowexecution event recorded it (the WFE producer snapshots
         *     WorkflowRef.ActionType); when no event carried it, the row
         *     surfaces the per-row missing_fields marker
         *     ("workflow.action_type: no audit event carries it") instead.
         */
        ConsoleExecutionHistoryWorkflowRef: {
            workflow_id?: string;
            workflow_name?: string;
            version?: string;
            /** @description Recorded workflow action type, verbatim (C7). */
            action_type?: string;
        };
        /** @description Reconstructed target identity; omitted (and marked missing) when no audit event carried it */
        ConsoleExecutionHistoryTarget: {
            /** @description Canonical target resource identity carried by the WFE/RO events */
            resource: string;
            /** @description Cluster provenance of the execution events (fleet scope) */
            cluster_id?: string;
        };
        /** @description One reconstructed phase-trajectory entry, in event order */
        ConsoleExecutionHistoryPhaseStep: {
            /** @enum {string} */
            phase: "Pending" | "Running" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            /** @enum {string} */
            previous_phase?: "Pending" | "Running" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            /**
             * Format: date-time
             * @description Event timestamp of the phase record
             */
            timestamp?: string;
        };
        /**
         * @description Sanitized reconstructed failure projection (DD-CONTRACT-001 v1.3
         *     classification fields only). The recorded free-text failure message
         *     is never surfaced — the same redaction rule as the live execution
         *     read. was_execution_failure is carried only when the audit
         *     event recorded it: an unset flag is an unknown, never a fabricated
         *     false.
         */
        ConsoleExecutionHistoryFailure: {
            /** @enum {string} */
            reason?: "OOMKilled" | "DeadlineExceeded" | "Forbidden" | "ResourceExhausted" | "ConfigurationError" | "ImagePullBackOff" | "TaskFailed" | "UnsupportedEngine" | "Unknown" | "Deduplicated";
            failed_task?: string;
            failed_step?: string;
            was_execution_failure?: boolean;
        };
        /**
         * @description Explicit contradictory-chain error carried verbatim from the DS
         *     reconstruction: the row fails closed (derived dimensions withheld
         *     by DS and never back-filled) instead of a best-effort row.
         */
        ConsoleExecutionHistoryRowError: {
            /** @enum {string} */
            code: "contradictory-events";
            detail: string;
        };
        /**
         * @description Reconstructed EffectivenessAssessment lifecycle dimension, verbatim
         *     EA phase vocabulary. The block is present when ANY lifecycle field
         *     was recorded; phase is OPTIONAL (C7): an assessment.completed
         *     event can survive without the separate phase-transition audit, so a
         *     block may carry the recorded reason/completion time/validity
         *     deadline with the phase absent (the row's missing_fields keep the
         *     missing-phase marker; no phase is inferred).
         */
        ConsoleExecutionHistoryLifecycle: {
            /** @enum {string} */
            phase?: "Pending" | "WaitingForPropagation" | "Stabilizing" | "Assessing" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            /** @enum {string} */
            assessment_reason?: "Full" | "Partial" | "NoExecution" | "MetricsTimedOut" | "Expired" | "SpecDrift" | "AlertDecayTimeout" | "Unrecoverable";
            /** Format: date-time */
            completed_at?: string;
            /** Format: date-time */
            validity_deadline?: string;
        };
        /** @description Reconstructed RemediationRequest application-state dimension; the CRD-level outcome is carried verbatim */
        ConsoleExecutionHistoryApplication: {
            overall_phase?: string;
            /** @enum {string} */
            outcome?: "Remediated" | "NoActionRequired" | "ManualReviewRequired" | "VerificationTimedOut" | "Inconclusive" | "DryRun";
        };
        /**
         * @description Reconstructed hash-comparison evidence. The current-spec hash
         *     requires a live assessment and is NEVER part of a reconstruction:
         *     it is carried as a per-row missing_fields marker
         *     ("current_spec_hash: requires live assessment").
         */
        ConsoleExecutionHistoryHash: {
            pre_remediation_spec_hash?: string;
            post_remediation_spec_hash?: string;
            hash_match?: boolean;
        };
        /**
         * @description Separately qualified reconstructed assessment dimension;
         *     per-component scores only, never aggregated. Each component pair
         *     is present ONLY when a component audit event recorded it — an
         *     absent component is omitted entirely, never serialized as
         *     {assessed:false} (a fabricated recorded-false classification).
         *     A recorded assessed:false serializes verbatim.
         */
        ConsoleExecutionHistoryAssessment: {
            /** @enum {string} */
            assessment_reason?: "Full" | "Partial" | "NoExecution" | "MetricsTimedOut" | "Expired" | "SpecDrift" | "AlertDecayTimeout" | "Unrecoverable";
            /**
             * @description Only recorded component pairs appear; absent components are
             *     omitted. The hash sub-block appears only when hash evidence
             *     was recorded — a component-only assessment carries no hash key
             *     at all (never an empty object).
             */
            components: {
                health?: components["schemas"]["ConsoleExecutionComponentScore"];
                hash?: components["schemas"]["ConsoleExecutionHistoryHash"];
                alert?: components["schemas"]["ConsoleExecutionComponentScore"];
                metrics?: components["schemas"]["ConsoleExecutionComponentScore"];
            };
        };
        /**
         * @description Reconstructed signal (alert resolution) dimension: the alert
         *     component's assessed/score pair plus the recorded signal evidence,
         *     never merged into one status. The assessed/score pair is present
         *     ONLY when an alert-assessed audit event recorded it — the signal
         *     evidence (name, resolution, count) derives from independent event
         *     classes, so a signal dimension without an alert pair carries no
         *     assessed field at all (never a fabricated {assessed:false}).
         */
        ConsoleExecutionHistorySignal: {
            assessed?: boolean;
            /** @description Recorded alert component score; absent when the component was not assessed or the recorded value is outside the 0-1 range */
            score?: number;
            /** @description Recorded name of the original triggering signal */
            name?: string;
            alert_resolved?: boolean;
            active_count?: number;
        };
        /**
         * @description Separately qualified reconstructed verification dimensions. Every
         *     dimension is independently sourced and optional: an absent
         *     dimension is carried on the row's missing_fields, never coerced or
         *     fabricated. The effectiveness dimension carries the DS
         *     reconstruction row's row-qualified score (cluster-qualified
         *     by construction) when present; a withheld or absent score surfaces
         *     as an explicit effectiveness missing_fields marker with the
         *     per-case reason; the live verification record keeps its own
         *     effectiveness surface.
         */
        ConsoleExecutionHistoryVerification: {
            lifecycle?: components["schemas"]["ConsoleExecutionHistoryLifecycle"];
            application?: components["schemas"]["ConsoleExecutionHistoryApplication"];
            assessment?: components["schemas"]["ConsoleExecutionHistoryAssessment"];
            effectiveness?: components["schemas"]["ConsoleExecutionEffectiveness"];
            signal?: components["schemas"]["ConsoleExecutionHistorySignal"];
            recovery?: components["schemas"]["ConsoleExecutionComponentScore"];
        };
        /**
         * @description One sanitized audit-reconstructed execution row mapped onto the
         *     Console execution vocabulary wherever reconstructable. Every value
         *     is carried verbatim from the audit events or explicitly omitted:
         *     missing_fields lists each unreconstructed dimension as a
         *     "dimension: reason" marker (absent-by-design dimensions included —
         *     never a fabricated zero value). observed-at provenance rides on
         *     the envelope (time of reconstruction, CC7.2); correlation_id rides
         *     along per row.
         */
        ConsoleExecutionHistoryRow: {
            /** @description WorkflowExecution name (the execution identity) as reconstructed from the audit events */
            id: string;
            namespace?: string;
            cluster_id?: string;
            /** @description Remediation lifecycle correlation key (RemediationRequest name) */
            correlation_id?: string;
            workflow?: components["schemas"]["ConsoleExecutionHistoryWorkflowRef"];
            target?: components["schemas"]["ConsoleExecutionHistoryTarget"];
            /**
             * @description Latest reconstructed phase, verbatim CRD vocabulary
             * @enum {string}
             */
            phase?: "Pending" | "Running" | "Cancelling" | "Completed" | "Failed" | "Cancelled";
            phase_history?: components["schemas"]["ConsoleExecutionHistoryPhaseStep"][];
            /** Format: date-time */
            created_at?: string;
            /** Format: date-time */
            started_at?: string;
            /** Format: date-time */
            completed_at?: string;
            /** @description Recorded human-readable execution duration, verbatim */
            duration?: string;
            failure?: components["schemas"]["ConsoleExecutionHistoryFailure"];
            error?: components["schemas"]["ConsoleExecutionHistoryRowError"];
            verification?: components["schemas"]["ConsoleExecutionHistoryVerification"];
            /**
             * @description complete = every recordable dimension was reconstructed from the events present; partial = at least one recordable dimension is missing (listed in missing_fields) or the row carries an error
             * @enum {string}
             */
            completeness: "complete" | "partial";
            /**
             * @description Per-dimension absence markers ("dimension: reason"), the
             *     nil-DS vocabulary precedent carried with its honest reason —
             *     e.g. "current_spec_hash: requires live assessment",
             *     "signal_target: no audit event carries it",
             *     "workflow.action_type: no audit event carries it".
             */
            missing_fields?: string[];
        };
        /**
         * @description The audit-reconstructed history list envelope. The source const is
         *     workflow-execution-history — NEVER workflow-execution: the Console
         *     renders live and reconstructed records as separately qualified
         *     dimensions and must never merge them. No freshness block applies:
         *     a reconstruction is not an observed-now live read; observed_at IS
         *     the reconstruction time.
         */
        ConsoleExecutionHistoryListPage: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "workflow-execution-history";
            /**
             * Format: date-time
             * @description Time of reconstruction (the DS row provenance, CC7.2)
             */
            observed_at: string;
            /**
             * @description partial when any served row is partial, carries a row error, or an unidentifiable row was skipped
             * @enum {string}
             */
            completeness: "complete" | "partial";
            executions: components["schemas"]["ConsoleExecutionHistoryRow"][];
            window: components["schemas"]["ConsoleExecutionHistoryWindow"];
            paging: components["schemas"]["ConsoleExecutionHistoryPaging"];
        };
        /**
         * @description The exact reconstructed history read envelope: detail and
         *     verification dimensions travel together on one reconstructed row.
         *     state is partial when the reconstruction carries missing
         *     dimensions or a contradictory-chain row error (invariant:
         *     completeness partial appears with state partial). The envelope
         *     mirrors the row's effectiveness absence marker when no
         *     row-qualified score was attached (the per-correlation
         *     score query is never consulted on this lane, so no score-seam
         *     failure can degrade the read).
         */
        ConsoleExecutionHistoryDetail: {
            state: components["schemas"]["ConsoleReadState"];
            request_id?: string;
            message?: string;
            /** @constant */
            source: "workflow-execution-history";
            /**
             * Format: date-time
             * @description Time of reconstruction (the DS row provenance, CC7.2)
             */
            observed_at: string;
            /** @enum {string} */
            completeness: "complete" | "partial";
            /** @description Envelope-level absence markers (e.g. effectiveness when the DS score cannot be safely scoped or was not recorded) */
            missing_fields?: string[];
            /** @description Echoes the requested execution id (exact-identity binding) */
            execution_id: string;
            execution: components["schemas"]["ConsoleExecutionHistoryRow"];
        };
        PolicyThreshold: {
            value: number;
            /** @constant */
            source: "runtime-config";
            /** @constant */
            kind: "rego-approval";
        };
        /** @description The workflow's single action type; description is resolved from the ActionType CR when present */
        WorkflowActionTypeRef: {
            name: string;
            /** @description ActionType spec.description.what; omitted when absent, never synthesized */
            description?: string;
        };
        /** @description One stored workflow version record; only stored fields, absent optionals omitted */
        WorkflowSummary: {
            /** @description Deterministic content-hash UUID (status.workflowId) */
            id: string;
            /** @description Exact semantic version (spec.version) */
            version: string;
            /** @description CRD metadata.name */
            name: string;
            /** @description spec.description.what */
            description?: string;
            /** @description spec.description.whenToUse */
            applicability?: string;
            actionType: components["schemas"]["WorkflowActionTypeRef"];
            /**
             * @description Authoritative publication/lifecycle label (status.catalogStatus), not health
             * @enum {string}
             */
            status?: "Active" | "Invalid" | "Pending" | "Deprecated" | "Archived" | "Disabled" | "Superseded";
            /**
             * Format: date-time
             * @description metadata.creationTimestamp; immutable for a given id because content changes produce a new id
             */
            createdAt?: string;
            /**
             * Format: date-time
             * @description status.registeredAt
             */
            registeredAt?: string;
        };
        /** @description Exact stored workflow version with the remaining stored description fields */
        WorkflowDetail: {
            id: string;
            version: string;
            name: string;
            description?: string;
            applicability?: string;
            actionType: components["schemas"]["WorkflowActionTypeRef"];
            /** @enum {string} */
            status?: "Active" | "Invalid" | "Pending" | "Deprecated" | "Archived" | "Disabled" | "Superseded";
            /** Format: date-time */
            createdAt?: string;
            /** Format: date-time */
            registeredAt?: string;
            /** @description spec.description.whenNotToUse */
            whenNotToUse?: string;
            /** @description spec.description.preconditions */
            preconditions?: string;
        };
        /** @description Complete catalog page; items is always present (empty array when no records match) because the console's fail-closed adapter treats its absence as a contract mismatch */
        WorkflowCatalogPage: {
            state: components["schemas"]["ConsoleReadState"];
            /**
             * Format: date-time
             * @description Authoritative time at which this page was observed by the backend read
             */
            observedAt: string;
            /** @enum {string} */
            completeness: "complete" | "partial";
            items: components["schemas"]["WorkflowSummary"][];
            /** @description Opaque continuation token present when more records remain */
            nextCursor?: string;
        };
        /**
         * @description The HTTP 200 body always carries the stored workflow record: the
         *     only success path sets it, and absent records are the separate 404
         *     state envelope.
         */
        WorkflowDetailPage: {
            state: components["schemas"]["ConsoleReadState"];
            /** Format: date-time */
            observedAt: string;
            workflow: components["schemas"]["WorkflowDetail"];
        };
        PolicyMetadata: {
            /** @enum {string} */
            type: "aiAnalysis" | "signalProcessing";
            configMapName: string;
            /** @enum {string} */
            configMapKey: "approval.rego" | "policy.rego";
            revision: string;
            threshold?: components["schemas"]["PolicyThreshold"];
        };
        HistoricalEvaluation: {
            /** @enum {string} */
            source: "AIAnalysis" | "SignalProcessing";
            /**
             * Format: date-time
             * @description Source-record evaluation timestamp; not a Console freshness marker
             */
            observedAt: string;
            /** @description Persisted evaluator policy hash, normalized by AF to `sha256:<hex>` when the stored value is bare 64-character hex. This is the same rendering as `PolicyEngineContext.revision`, so policy-context evaluations are directly comparable; non-hash values pass through unchanged. */
            policyHash?: string;
            matchedRules?: string[];
            decision?: string;
            /** @description Remediation correlation (RemediationRequest name) for this recorded evaluation; present only when the source record carries it */
            caseId?: string;
            /**
             * Format: uri-reference
             * @description Server-issued authorized audit-lifecycle link for the case (inventoryLink precedent); the target enforces kubernaut_get_audit_trail independently
             */
            caseLink?: string;
        };
        /** @description Runtime health with provenance. Unknown is explicit and never coerced to healthy. */
        PolicyEngineHealth: {
            /** @enum {string} */
            status: "healthy" | "degraded" | "unknown";
            /** @description Persisted field the status was derived from, or `not-recorded` when no signal exists */
            source: string;
            /**
             * Format: date-time
             * @description Source-record observation time for the derived status; omitted when unknown
             */
            observedAt?: string;
        };
        PolicyEngineContext: {
            /** @enum {string} */
            type: "aiAnalysis" | "signalProcessing";
            configMapName: string;
            configMapKey: string;
            revision: string;
            /** @constant */
            revisionSource: "configMap-content";
            /**
             * Format: date-time
             * @description Newest policy ConfigMap managedFields time, or the creation timestamp when no managedFields time exists; not a GitOps synchronization claim
             */
            updatedAt?: string;
            /** @enum {string} */
            updatedAtSource?: "managedFields" | "creationTimestamp";
            threshold?: components["schemas"]["PolicyThreshold"];
            health: components["schemas"]["PolicyEngineHealth"];
            /** @description Rego source text read from the configured ConfigMap key, read-only and capped per engine */
            source: string;
            /** @description True when the disclosure cap cut the stored Rego text */
            sourceTruncated: boolean;
            /**
             * @description Newest-first recorded evaluations; AIAnalysis only. SignalProcessing
             *     always serves an explicit empty array because its CRD does not
             *     persist evaluation fields. In the current CRD writer,
             *     `approvalContext.policyEvaluation` exists only when approval was
             *     required, so an auto-approving cluster legitimately serves an empty
             *     array while health is still derived from `status.approval`.
             *     `PolicyEvaluation.matchedRules` has no in-repo writer today and is
             *     passed through only when present.
             */
            recentEvaluations: components["schemas"]["HistoricalEvaluation"][];
        };
        PolicyContextPage: {
            /** @constant */
            apiVersion: "console.kubernaut.ai/v1";
            /** @constant */
            kind: "PolicyContext";
            state: components["schemas"]["ConsoleReadState"];
            /** @constant */
            source: "policy-configmaps";
            /** Format: date-time */
            observedAt: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /** @enum {string} */
            completeness: "complete" | "partial";
            engines: components["schemas"]["PolicyEngineContext"][] & (unknown & unknown);
        };
        /**
         * @description Bounded freshness metadata for the completed backend read. This is not
         *     a transactional snapshot or a source synchronization watermark.
         */
        ConsoleFreshness: {
            /** @enum {string} */
            state: "fresh" | "stale";
            /** Format: date-time */
            as_of: string;
        };
        PolicyScopeItem: {
            id: string;
            resource: components["schemas"]["ManagedResource"];
            currentPolicies: components["schemas"]["PolicyMetadata"][];
            historicalEvaluations?: components["schemas"]["HistoricalEvaluation"][];
            /** Format: uri-reference */
            inventoryLink: string;
        };
        PolicyScopePage: {
            /** @constant */
            apiVersion: "console.kubernaut.ai/v1";
            /** @constant */
            kind: "PolicyScopeList";
            state: components["schemas"]["ConsoleReadState"];
            /**
             * Format: date-time
             * @description Time at which this page was observed by the backend read
             */
            observedAt: string;
            freshness: components["schemas"]["ConsoleFreshness"];
            /** @enum {string} */
            completeness: "complete" | "partial";
            items?: components["schemas"]["PolicyScopeItem"][];
            nextCursor?: string;
        };
        /** @description RFC 9457 Problem Details structure used for structured error responses. Used by authentication failure (401), rate limiting (429), MCP disabled (501), and readiness probe (503) responses. The request_id member is an RFC 9457 §3.2 extension member carrying the AF request identifier for log correlation. */
        ProblemDetail: {
            /** Format: uri */
            type: string;
            title: string;
            status: number;
            detail?: string;
            instance?: string;
            /** @description Bounded request identifier from AF middleware, present when the emitter has a request context (RFC 9457 §3.2 extension member). */
            request_id?: string;
        };
    };
    responses: never;
    parameters: {
        /** @description Cluster identity, optional — when the parameter is absent the read targets the hub cluster — the hub has no name and no token. Under the ratified contract a supplied-but-empty value is rejected with 400 (omit the parameter for hub-local reads). Every value must be a gateway-MCP-CRD-derived fleet cluster name, served for exact reads and — with a granted non-local namespace-list SAR — for managed-resource lists dispatched to FMC. A non-empty identity that cannot be routed fails closed (never a hub fallback) */
        ConsoleClusterID: string;
        ConsoleNamespace: string;
        ConsoleGroup: string;
        ConsoleVersion: string;
        ConsoleKind: string;
        ConsoleName: string;
        ConsoleResourceID: string;
        /** @description Bounded page size; defaults to 50 and cannot exceed 100. Presence decides — an explicitly supplied empty value (?limit=) or a value outside 1..100 is rejected with 400, not defaulted (ratified contract). */
        ConsoleLimit: number;
        /** @description Opaque continuation token returned by a previous list page */
        ConsoleCursor: string;
        /** @description Canonical RemediationWorkflow publication/lifecycle label (status.catalogStatus) */
        ConsoleWorkflowStatus: "Active" | "Invalid" | "Pending" | "Deprecated" | "Archived" | "Disabled" | "Superseded";
        /** @description Opaque continuation token exactly as returned by a previous catalog page (nextCursor) */
        ConsoleWorkflowCursor: string;
        /** @description PascalCase action type name matching the CRD contract (spec.actionType) */
        ConsoleWorkflowActionType: string;
        /** @description Bounded catalog page size; defaults to 100 and cannot exceed 500. Presence decides — an explicitly supplied empty value (?limit=) or a value outside 1..500 is rejected with 400, not defaulted (ratified contract). */
        ConsoleWorkflowLimit: number;
    };
    requestBodies: never;
    headers: {
        /** @description Opaque canonical lowercase UUIDv4 identifying the current API Frontend process. Returned only after authentication on lifecycle routes. */
        BackendIncarnation: string;
        /** @description Present only when the authenticated post-authentication limiter rejects the request; absent when the pre-authentication IP limiter rejects it. */
        BackendIncarnationConditional429: string;
    };
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getHealthz: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Process is alive */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "text/plain": "ok";
                };
            };
        };
    };
    getReadyz: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Service is ready */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "text/plain": "ok";
                };
            };
            /** @description Service is not ready (draining or dependencies unavailable) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
        };
    };
    getMetrics: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Prometheus scrape response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/openmetrics-text": string;
                    "text/plain": string;
                };
            };
        };
    };
    getAgentCard: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Agent Card JSON */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AgentCard"];
                };
            };
        };
    };
    getConsoleBackendContract: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Current process incarnation */
            200: {
                headers: {
                    /** @description The contract must not be cached. */
                    "Cache-Control"?: "no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["BackendIncarnationContract"];
                };
            };
        };
    };
    postA2AInvoke: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["JsonRpcRequest"];
            };
        };
        responses: {
            /** @description JSON-RPC 2.0 response. Authenticated responses include the backend-incarnation lifecycle header. */
            200: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JsonRpcResponse"];
                };
            };
            /** @description Missing or invalid Bearer token */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Rate limit exceeded. The lifecycle header is absent when the pre-authentication IP limiter rejects the request and present when authenticated post-authentication rate limiting rejects it. */
            429: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnationConditional429"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
        };
    };
    postA2ARoot: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["JsonRpcRequest"];
            };
        };
        responses: {
            /** @description JSON-RPC 2.0 response. Authenticated responses include the backend-incarnation lifecycle header. */
            200: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JsonRpcResponse"];
                };
            };
            /** @description Missing or invalid Bearer token */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Rate limit exceeded. The lifecycle header is absent when the pre-authentication IP limiter rejects the request and present when authenticated post-authentication rate limiting rejects it. */
            429: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnationConditional429"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
        };
    };
    postMCP: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["JsonRpcRequest"];
            };
        };
        responses: {
            /** @description JSON-RPC response (plain JSON or SSE stream). Authenticated responses include the backend-incarnation lifecycle header. */
            200: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JsonRpcResponse"];
                    "text/event-stream": string;
                };
            };
            /** @description Missing or invalid Bearer token */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Rate limit exceeded. The lifecycle header is absent when the pre-authentication IP limiter rejects the request and present when authenticated post-authentication rate limiting rejects it. */
            429: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnationConditional429"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description MCP not enabled */
            501: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description SSE connection cap reached after authentication */
            503: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
        };
    };
    postA2AStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["StatusSubscribeRequest"];
            };
        };
        responses: {
            /** @description Status Server-Sent Events stream */
            200: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "text/event-stream": components["schemas"]["StatusUpdateFrame"] | components["schemas"]["StatusClosingFrame"];
                };
            };
            /** @description JSON-RPC error envelope (message names the failure): invalid_request for parse and body-limit failures, method_not_found, invalid_params for an empty rr_id, and rr_not_found for an unknown RemediationRequest. Error-code table in DD-AF-008. */
            400: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JsonRpcResponse"];
                };
            };
            /** @description Missing or invalid Bearer token; no lifecycle header is returned. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Rate limit exceeded. The lifecycle header is absent for pre-authentication IP rejection and present for authenticated post-authentication rejection. */
            429: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnationConditional429"];
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description SSE connection cap reached after authentication */
            503: {
                headers: {
                    "X-Kubernaut-Backend-Incarnation": components["headers"]["BackendIncarnation"];
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
        };
    };
    getConsolePolicyScope: {
        parameters: {
            query?: {
                /** @description Cluster identity, optional — when the parameter is absent the read targets the hub cluster — the hub has no name and no token. Under the ratified contract a supplied-but-empty value is rejected with 400 (omit the parameter for hub-local reads). Every value must be a gateway-MCP-CRD-derived fleet cluster name, served for exact reads and — with a granted non-local namespace-list SAR — for managed-resource lists dispatched to FMC. A non-empty identity that cannot be routed fails closed (never a hub fallback) */
                cluster_id?: components["parameters"]["ConsoleClusterID"];
                namespace?: components["parameters"]["ConsoleNamespace"];
                group?: components["parameters"]["ConsoleGroup"];
                version?: components["parameters"]["ConsoleVersion"];
                kind?: components["parameters"]["ConsoleKind"];
                name?: components["parameters"]["ConsoleName"];
                resource_id?: components["parameters"]["ConsoleResourceID"];
                /** @description Bounded page size; defaults to 50 and cannot exceed 100. Presence decides — an explicitly supplied empty value (?limit=) or a value outside 1..100 is rejected with 400, not defaulted (ratified contract). */
                limit?: components["parameters"]["ConsoleLimit"];
                /** @description Opaque continuation token returned by a previous list page */
                cursor?: components["parameters"]["ConsoleCursor"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Complete policy/scope projection, including an empty page when no records match */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PolicyScopePage"];
                };
            };
            /** @description Invalid, duplicated, unsupported, supplied-but-empty, or malformed query parameter or filter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Endpoint capability, requested list scope, or non-local namespace-list SAR denied */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Required source is unavailable or incomplete */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsolePolicyContext: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Complete two-engine policy-context projection */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PolicyContextPage"];
                };
            };
            /** @description Any query parameter, duplicated parameter or malformed query encoding */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Named capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Policy source, history, authorizer or read guard unavailable */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleManagedResources: {
        parameters: {
            query?: {
                /** @description Cluster identity, optional — when the parameter is absent the read targets the hub cluster — the hub has no name and no token. Under the ratified contract a supplied-but-empty value is rejected with 400 (omit the parameter for hub-local reads). Every value must be a gateway-MCP-CRD-derived fleet cluster name, served for exact reads and — with a granted non-local namespace-list SAR — for managed-resource lists dispatched to FMC. A non-empty identity that cannot be routed fails closed (never a hub fallback) */
                cluster_id?: components["parameters"]["ConsoleClusterID"];
                namespace?: components["parameters"]["ConsoleNamespace"];
                group?: components["parameters"]["ConsoleGroup"];
                version?: components["parameters"]["ConsoleVersion"];
                kind?: components["parameters"]["ConsoleKind"];
                name?: components["parameters"]["ConsoleName"];
                resource_id?: components["parameters"]["ConsoleResourceID"];
                /** @description Bounded page size; defaults to 50 and cannot exceed 100. Presence decides — an explicitly supplied empty value (?limit=) or a value outside 1..100 is rejected with 400, not defaulted (ratified contract). */
                limit?: components["parameters"]["ConsoleLimit"];
                /** @description Opaque continuation token returned by a previous list page */
                cursor?: components["parameters"]["ConsoleCursor"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Complete inventory page, including an empty page when no records match */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ManagedResourcePage"];
                };
            };
            /** @description Invalid, duplicated, unsupported, supplied-but-empty, or malformed query parameter or filter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Endpoint capability, requested list scope, or non-local namespace-list SAR denied */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Required source is unavailable or incomplete */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleManagedResource: {
        parameters: {
            query?: {
                /** @description Cluster identity, optional — when the parameter is absent the read targets the hub cluster — the hub has no name and no token. Under the ratified contract a supplied-but-empty value is rejected with 400 (omit the parameter for hub-local reads). Every value must be a gateway-MCP-CRD-derived fleet cluster name, served for exact reads and — with a granted non-local namespace-list SAR — for managed-resource lists dispatched to FMC. A non-empty identity that cannot be routed fails closed (never a hub fallback) */
                cluster_id?: components["parameters"]["ConsoleClusterID"];
            };
            header?: never;
            path: {
                /** @description Opaque canonical resource ID returned by the list operation */
                resourceID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Sanitized managed-resource identity */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ManagedResource"];
                };
            };
            /** @description Invalid or contradictory exact-read filter, or a supplied-but-empty cluster_id */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Denied non-local namespace-list SAR (forbidden) */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Resource is absent or local target access is denied */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Required source is unavailable or incomplete */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleWorkflows: {
        parameters: {
            query?: {
                /** @description Canonical RemediationWorkflow publication/lifecycle label (status.catalogStatus) */
                status?: components["parameters"]["ConsoleWorkflowStatus"];
                /** @description PascalCase action type name matching the CRD contract (spec.actionType) */
                actionType?: components["parameters"]["ConsoleWorkflowActionType"];
                /** @description Bounded catalog page size; defaults to 100 and cannot exceed 500. Presence decides — an explicitly supplied empty value (?limit=) or a value outside 1..500 is rejected with 400, not defaulted (ratified contract). */
                limit?: components["parameters"]["ConsoleWorkflowLimit"];
                /** @description Opaque continuation token exactly as returned by a previous catalog page (nextCursor) */
                cursor?: components["parameters"]["ConsoleWorkflowCursor"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Complete catalog page, including an empty page when no records match */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WorkflowCatalogPage"];
                };
            };
            /** @description Invalid, duplicated, unsupported, supplied-but-empty, or malformed query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Capability SAR denied or service-account identity rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Catalog source is unavailable */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleWorkflow: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Deterministic content-hash UUID (RemediationWorkflow status.workflowId) */
                workflowId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Exact stored workflow version */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WorkflowDetailPage"];
                };
            };
            /** @description Invalid or unsupported query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Capability SAR denied or service-account identity rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Workflow id/version pair is absent or does not match */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Catalog source is unavailable */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleAuditLifecycle: {
        parameters: {
            query: {
                /** @description Remediation correlation ID (remediation_id / RR name) the lifecycle is reconstructed for */
                correlation_id: string;
                /** @description Bounded event page size; defaults to 50 and cannot exceed 200 */
                limit?: number;
                /** @description Opaque forward continuation token returned by a previous page; pass a previous page's next_cursor back unchanged */
                cursor?: components["schemas"]["AuditLifecycleCursor"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One bounded lifecycle page, including an empty page when the offset is past the end of a resolvable correlation */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditLifecyclePage"];
                };
            };
            /** @description Invalid, duplicated or unsupported query parameter, including an invalid forward cursor, a supplied-but-empty value, or a malformed query encoding */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Audit lifecycle read capability (narrow l3-audit grant) denied */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Correlation ID is unresolvable, out of scope, or spans multiple remediation cases (fail-closed; never another record's events) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Required source is unavailable, the authorization check failed (fail-closed), or the correlation exceeds the 20,000-event case-uniqueness scan bound (reads of such correlations fail closed on every page). */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleSessionEvents: {
        parameters: {
            query?: {
                /** @description Inclusive RFC3339 timestamp floor (events with Timestamp >= after). Composes FIRST: the floor applies to the full store, then `tail` selects the most recent N floor-passing events. A floor-qualifying event is never silently dropped by the tail window. Omitted means no floor. */
                after?: string;
                /** @description Most-recent-N window applied AFTER the `after` floor (and the `cursor` bound, when supplied); defaults to 200 and cannot exceed 500. The bound is deliberate and justified by the bounded remediation session (60m default timeout, bounded 5-10m RCA). Events outside the window are reachable via the `cursor` backward walk; a cut of floor-passing events is reported via completeness: truncated. */
                tail?: number;
                /** @description Opaque backward-paging cursor: the `message_id` of the oldest event of a previously served page for this same session. Selects events strictly below that event's stored position (after floor, then cursor bound, then tail). A value failing the TranscriptCursor shape is rejected 400 before resolution; a well-formed value is resolved only against this session's stored parts — one that does not resolve here (including a value naming another session's event) is a 404 — honest unavailable, never another session's events and never an empty-but-successful page. Omitted means no bound (the newest window). */
                cursor?: components["schemas"]["TranscriptCursor"];
            };
            header?: never;
            path: {
                /** @description Exact session ID (no name, partial or latest resolution); an empty-value reference is invalid */
                sessionID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Transcript window; state=success with events, state=empty for a resolvable session with zero events after the floor and below the cursor bound, when supplied (never an empty stand-in for a missing session) */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SessionTranscriptPage"];
                };
            };
            /** @description Invalid, duplicated or unsupported query parameter, a supplied-but-empty value, a malformed query encoding, a malformed cursor, or a malformed session reference */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Transcript capability denied, service-account identity rejected, or the caller is not the session's owning user */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Session is absent (unknown, never created, lost to a restart of the process-bound store, or deleted by terminal retention), or a well-formed cursor resolves to no stored part — fail closed, never another session's events and never an empty-but-successful page */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Session source unwired, the authorization check failed (fail-closed), or the serialized response exceeds the response budget (an over-budget read can be retried with a smaller tail). */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleClusters: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Complete registry projection, including an empty page when no clusters are registered */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleClusterListPage"];
                };
            };
            /** @description Any query parameter on a parameterless read */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Cluster-list capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Fleet topology unwired, registry not ready, or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleCluster: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @description Exact registry cluster ID (no name, partial or latest resolution). The hub cluster is not addressable here — it has no fleet identity; an empty-value reference is invalid */
                clusterID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Exact registry identity/classification record */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleClusterDetail"];
                };
            };
            /** @description Malformed cluster reference */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Cluster-get capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Unknown or out-of-scope cluster reference (fail closed, no fallback) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Fleet topology unwired, registry not ready, or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleRemediationCases: {
        parameters: {
            query?: {
                /** @description Exact overall-phase filter (canonical remediation phase) */
                phase?: "Pending" | "Processing" | "Analyzing" | "AwaitingApproval" | "Executing" | "Verifying" | "Blocked" | "Cancelling" | "Completed" | "Failed" | "TimedOut" | "Skipped" | "Cancelled";
                /** @description Exact target-resource kind filter (no length cap — the stored target kind is unbounded; the server validates charset only) */
                kind?: string;
                /** @description Exact remediation request name filter */
                name?: string;
                /** @description Page size (1-200; default 50) */
                limit?: number;
                /**
                 * @description Opaque forward cursor from a previous page's next_cursor.
                 *     Server-issued continuations always advance at least one row;
                 *     a supplied v1:0 is rejected (an omitted cursor is the first
                 *     page).
                 */
                cursor?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Filtered, paged case summaries (state empty on a first page with no matching cases) */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleRemediationCaseListPage"];
                };
            };
            /** @description Malformed or unsupported query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Case-list capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Request source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleRemediationCase: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Exact remediation request name (no partial or latest
                 *     resolution). The pattern bounds the character set; bare "."
                 *     and ".." references never reach the handler — the router
                 *     normalizes literal dot segments with a 301 redirect — while
                 *     percent-encoded dot segments (%2E) reach the handler and are
                 *     rejected with 400.
                 */
                rrID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Exact typed case record (state partial when the DS attribution enrichment degraded) */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleRemediationCaseDetail"];
                };
            };
            /** @description Malformed remediation case reference or query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Case-get capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Unknown remediation case reference (fail closed, no fallback) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Request source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleRemediationCaseWorkspace: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Exact remediation request name (no partial or latest
                 *     resolution). The pattern bounds the character set; bare "."
                 *     and ".." references never reach the handler — the router
                 *     normalizes literal dot segments with a 301 redirect — while
                 *     percent-encoded dot segments (%2E) reach the handler and are
                 *     rejected with 400.
                 */
                rrID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
             * @description Workspace relationship envelope. The verification outcome
             *     (verified, unverified or missing) is ALWAYS carried on a
             *     successful read; the workspace record (session name, phase,
             *     creation time) is present ONLY when the outcome is verified —
             *     unverified and missing withhold all session data (AC-6).
             */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleRemediationCaseWorkspaceDetail"];
                };
            };
            /** @description Malformed remediation case reference or query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Case-get capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Unknown remediation case reference (fail closed, no fallback) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Request or session source unavailable, session cache not ready, or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleWorkflowExecutions: {
        parameters: {
            query?: {
                /** @description Exact recorded workflow catalog id filter (hexadecimal catalog id) */
                workflowId?: string;
                /** @description Page size (1-500; default 100) */
                limit?: number;
                /**
                 * @description Opaque forward cursor from a previous page's next_cursor.
                 *     Server-issued continuations always advance at least one row;
                 *     a supplied v1:0 is rejected (an omitted cursor is the first
                 *     page).
                 */
                cursor?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
             * @description Filtered, paged execution summaries. Completeness is scoped to
             *     the population the request defines: with a workflowId filter,
             *     that population is the records matching the exact id —
             *     records with an unrecorded workflow id are outside the
             *     filtered population and do not affect completeness, so a
             *     filtered FIRST page with no matches is state empty with
             *     completeness complete. Without a filter, the population is
             *     the whole history: when no record can be projected (for
             *     example it lacks a recorded workflow id), the response is
             *     state success with completeness partial — an incomplete read,
             *     not a confirmed empty result. An empty continuation page (a
             *     cursor advanced past records deleted between pages) is state
             *     success — page drift — while only a confirmed-empty first
             *     page (offset 0, no skipped records) is state empty.
             */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleExecutionListPage"];
                };
            };
            /** @description Malformed or unsupported query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Execution-list capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Execution source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleWorkflowExecution: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Exact WorkflowExecution name (no partial, latest or
                 *     first-record resolution). The pattern bounds the character
                 *     set; bare "." and ".." references never reach the handler —
                 *     the router normalizes literal dot segments with a 301 redirect
                 *     — while percent-encoded dot segments (%2E) reach the handler
                 *     and are rejected with 400.
                 */
                executionID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Exact typed execution record */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleExecutionDetail"];
                };
            };
            /** @description Malformed execution reference or query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Execution-get capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Unknown execution reference (fail closed, no fallback) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Execution source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleExecutionVerification: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Exact WorkflowExecution name whose verification/outcome record
                 *     is read (no partial or latest resolution).
                 */
                executionID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Separately qualified verification/outcome record (state partial when the DS effectiveness enrichment degraded) */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleExecutionVerificationDetail"];
                };
            };
            /** @description Malformed execution reference or query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Execution-get capability denied or service account rejected */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Unknown execution reference or unresolvable verification chain (fail closed, no fallback) */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description Execution source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    listConsoleWorkflowExecutionHistory: {
        parameters: {
            query?: {
                /**
                 * @description Exact-identity reconstruction mode: every execution row for
                 *     this remediation lifecycle (the CC7.2 reconstruction join key).
                 *     A lowercase RemediationRequest name (a DNS-1123 subdomain —
                 *     dot-separated labels); an invalid value is rejected, never
                 *     broadened to the windowed list.
                 */
                correlationId?: string;
                /**
                 * @description Tier 1 lookback window bound (Go duration string, default 24h;
                 *     DS default applies when omitted). Must be smaller than the
                 *     effective tier2Window (SI-10).
                 */
                tier1Window?: string;
                /**
                 * @description Tier 2 lookback window — the effective LIST window when no
                 *     correlationId is given (Go duration string, default 2160h / 90d;
                 *     DS default applies when omitted).
                 */
                tier2Window?: string;
                /**
                 * @description Optional fleet-scoping filter: only audit events
                 *     recorded on the named cluster contribute to rows. A
                 *     clusterId-filtered read is cluster-qualified in its audit
                 *     event.
                 */
                clusterId?: string;
                /** @description Page size (1-200; DS default 50 applies when omitted) */
                limit?: number;
                /**
                 * @description Opaque continuation cursor from a previous page's
                 *     next_cursor (the DS-issued token). Malformed cursors are
                 *     rejected with 400 (SI-10). The bound is derived from the
                 *     maximum token Data Storage can mint: base64url of a JSON
                 *     payload (identity + sort key + window-bound fields) whose
                 *     encoder HTML-escapes <, > and & as six-byte sequences. With
                 *     every identity byte escaped at its storage bound
                 *     (cluster_id VARCHAR(255), namespace VARCHAR(253),
                 *     execution_name ≤253, correlation_id maxLength 255) the
                 *     worst-case token is ≈8328 characters; 16384 accepts every
                 *     server-issued token while staying a bounded check.
                 */
                cursor?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
             * @description Audit-reconstructed execution-history rows, newest first. An
             *     empty first page is state empty only when the reconstruction
             *     is a confirmed empty population (correlation mode with no
             *     audit events, or a windowed page with neither identifiable nor
             *     skipped rows AND no events_truncated retrieval cap — a
             *     truncated page was built from the newest retained events only
             *     and cannot confirm an empty population); every other page
             *     states success — AU-11 never implies a total.
             */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleExecutionHistoryListPage"];
                };
            };
            /** @description Malformed or unsupported query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description History-list capability denied or service account rejected (a live executions capability does NOT authorize this route) */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /** @description DS reconstruction source unavailable or authorizer failure (fail closed) */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
    getConsoleWorkflowExecutionHistory: {
        parameters: {
            query?: {
                /**
                 * @description Optional qualified row address (C5 —
                 *     use the recorded correlation_id of the listed row): switches
                 *     the resolution scan to correlation mode, the same UNBOUNDED
                 *     population the correlation-scoped list served, so a retained
                 *     row older than the default 90-day list window is still
                 *     resolvable. Every supplied scope field must match the row
                 *     exactly; a mismatch is a clean not_found, never a substitution.
                 *     A supplied-but-empty value is rejected 400 (SI-10).
                 */
                correlationId?: string;
                /**
                 * @description Optional fleet scoping of the qualified row address: narrows
                 *     the resolution scan DS-side. With two fleet clusters sharing
                 *     the same RR+WFE names, a cluster-scoped read addresses that
                 *     cluster's row specifically; an unscoped read keeps the
                 *     documented name-only newest-wins rule.
                 */
                clusterId?: string;
                /**
                 * @description Optional namespace scoping of the qualified row address,
                 *     matched against the row's recorded namespace (a DNS-1123
                 *     label). A supplied namespace never matches a row without a
                 *     recorded namespace (marker rows).
                 */
                namespace?: string;
            };
            header?: never;
            path: {
                /**
                 * @description Exact WorkflowExecution name whose reconstruction is read (no
                 *     partial, latest or first-record resolution). The pattern bounds
                 *     the character set; bare "." and ".." references never reach the
                 *     handler — the router normalizes literal dot segments with a 301
                 *     redirect — while percent-encoded dot segments (%2E) reach the
                 *     handler and are rejected with 400.
                 */
                executionID: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /**
             * @description Exact reconstructed execution record (state partial when the
             *     reconstruction carries missing dimensions or a contradictory-
             *      chain row error; the row-qualified effectiveness score rides
             *      the DS reconstruction row when present — otherwise the
             *      explicit per-case marker is carried instead).
             */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleExecutionHistoryDetail"];
                };
            };
            /** @description Malformed execution reference or query parameter */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description Missing or invalid authentication */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["ProblemDetail"];
                };
            };
            /** @description History-get capability denied or service account rejected (a live executions capability does NOT authorize this route) */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /**
             * @description Confirmed absence: the (scoped) scan exhausted the reconstruction
             *     population with no matching row AND no truncation was observed on
             *     any scanned page. Never returned when the scan was incomplete —
             *     see 503.
             */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
            /**
             * @description Incomplete read (absence cannot be proven) or source failure: the
             *     audit-event retrieval was truncated on any scanned page (the
             *     unread older events may carry the requested execution), the
             *     bounded scan's page budget was exhausted before resolution, or
             *     the DS reconstruction source / authorizer failed (fail closed).
             */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ConsoleStateEnvelope"];
                };
            };
        };
    };
}
