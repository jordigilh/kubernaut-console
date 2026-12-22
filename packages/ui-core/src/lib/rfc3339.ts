/**
 * #402: the canonical RFC3339 timestamp shape (the family's pattern —
 * clusters-read.ts:46 and six siblings carry verbatim copies; THIS module
 * is the shared definition new code imports. The sibling consolidation is
 * tracked as family debt (#424-class); this PR's surfaces use the canonical).
 */
export const RFC3339_SHAPE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
