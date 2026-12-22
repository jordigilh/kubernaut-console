/**
 * #402: the shared RFC3339 timestamp-shape pattern. Matches the family's
 * existing pattern (clusters-read.ts:46 and six verbatim siblings — their
 * consolidation is #424-class family debt, out of this PR's diff). NOTE:
 * like the family pattern, this accepts the space-separator and lowercase-z
 * permissive forms; stricter RFC3339-only enforcement would diverge from
 * the family and is a family-wide decision, not a per-module one.
 */
export const RFC3339_SHAPE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
