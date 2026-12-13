// The GENERATOR-LIMITATIONS banner prepended to the generated typed
// declarations. Single source of truth for gen:oas and verify:oas.
//
// The banner documents the two known type-safety over-statements of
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
 * contract source of truth (DD-API-001), NOT these generated types. Two
 * known type-safety over-statements of openapi-typescript 7.13 are documented
 * here so no consumer trusts the generated type where the schema is looser:
 *
 * 1. ConsoleRemediationCaseWorkspaceWithheld (yaml lines 2526-2527): the
 *    schema's \`not: { required: [workspace] }\` forbids a workspace record on
 *    withheld (unverified/missing) outcomes; openapi-typescript does not
 *    support the JSON-Schema \`not\` keyword, so the generated type still
 *    permits the combination. Runtime enforcement lives in
 *    investigations-read.ts: a withheld outcome carrying workspace data
 *    fails closed as unavailable (AC-6).
 * 2. BackendIncarnationConditional429 (yaml lines 1432-1434): the schema
 *    marks X-Kubernaut-Backend-Incarnation \`required: false\` (a
 *    pre-authentication 429 omits it); openapi-typescript emits the header
 *    key as required-typed in the generated 429 declarations. No console
 *    code reads this header (zero non-generated references).
 *
 * Hand-narrowing the generated types is deliberately NOT done: gen:oas
 * overwrites this file wholesale, so any hand override would be silently
 * destroyed by the next regeneration.
 *
 * Reassessment of both records is AUTOMATED (issue #317): oas/pin.json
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
