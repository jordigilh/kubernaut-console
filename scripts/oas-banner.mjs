// The GENERATOR-LIMITATIONS banner prepended to the generated typed
// declarations. Single source of truth for gen:oas and verify:oas.
//
// The banner documents the four known type-safety over-statements of
// openapi-typescript 7.13 against the vendored contract, so no consumer
// trusts the generated type where the schema is looser. Hand-narrowing the
// generated types is deliberately NOT done: gen:oas overwrites the file
// wholesale, so any hand override would be silently destroyed by the next
// regeneration.

export const GENERATOR_LIMITATIONS_BANNER = `/* GENERATOR-LIMITATIONS BEGIN
 *
 * This file is GENERATED (pnpm --filter @kubernaut/ui-core run gen:oas) from
 * the vendored, pinned contract packages/ui-core/oas/apifrontend-v1.yaml.
 * The vendored YAML — together with packages/ui-core/oas/pin.json — is the
 * contract source of truth (DD-API-001), NOT these generated types. Four
 * known type-safety over-statements of openapi-typescript 7.13 are documented
 * here so no consumer trusts the generated type where the schema is looser:
 *
 * 1. ConsoleRemediationCaseWorkspaceWithheld (yaml lines 3448-3449): the
 *    schema's \`not: { required: [workspace] }\` forbids a workspace record on
 *    withheld (unverified/missing) outcomes; openapi-typescript does not
 *    support the JSON-Schema \`not\` keyword, so the generated type still
 *    permits the combination. Runtime enforcement lives in
 *    investigations-read.ts: a withheld outcome carrying workspace data
 *    fails closed as unavailable (AC-6).
 * 2. BackendIncarnationConditional429 (yaml lines 2036-2038): the schema
 *    marks X-Kubernaut-Backend-Incarnation \`required: false\` (a
 *    pre-authentication 429 omits it); openapi-typescript emits the header
 *    key as required-typed in the generated 429 declarations. No console
 *    code reads this header (zero non-generated references).
 * 3. postA2AStatus 200 body (issue #509, pin 51e97aaf; yaml lines
 *    353-359): the 200 text/event-stream media type is
 *    oneOf[StatusUpdateFrame, StatusClosingFrame] — openapi-typescript
 *    types the response body as a SINGLE frame union, but the wire body is
 *    a SEQUENCE of frames (status/update frames, a status/closing frame,
 *    interleaved \`: heartbeat\` comment frames per DD-AF-008). The generated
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
 *    as null); the generated \`id?: string | number\` over-states a TS
 *    number's reach — JSON numbers parsed as IEEE doubles lose precision
 *    above 2^53. No console code PARSES the echoed id: the echo rides the
 *    HTTP 400 error envelope (JsonRpcResponse), and postForSSE never reads
 *    a non-OK body (it returns only {kind, status, statusText}); the
 *    client only WRITES string ids. (The in-stream \`parsed.error\` branch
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
`;

/** The anchor the committed file must start with (used by verify:oas). */
export const BANNER_ANCHOR = "/* GENERATOR-LIMITATIONS BEGIN";
