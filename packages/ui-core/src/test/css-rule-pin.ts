/**
 * #510: a shared, self-tested CSS rule walker for the source-level CSS
 * contract tests (the css-token-pin.ts precedent — one parser, many test
 * files; the pre-consolidation copies had already drifted). Self-tested in
 * css-rule-pin.test.ts against the false-pass shapes the review rounds
 * found: comment-hidden blocks, grouped/multiline selectors, compound-tail
 * selectors, at-rule-nested blocks, adjacent duplicate declarations,
 * missing trailing semicolons, and wrapped declaration values.
 *
 * Receipted limitations, stated where the claims are made: rules are
 * matched on the EXACT comma-separated selector (compound ancestors with
 * their own specificity are not tracked); at-rule-nested blocks
 * participate UNCONDITIONALLY (media context is ignored — today's shape
 * in every consuming stylesheet; a themed override widens this walker).
 */
export type CssDeclarations = Map<string, string>;

export function cssDeclarationsOf(block: string): CssDeclarations {
  const map = new Map<string, string>();
  for (const declaration of block.split(";")) {
    // Whitespace-normalize first: a value wrapped across lines is still
    // one value.
    const normalized = declaration.replace(/\s+/g, " ");
    const parsed = normalized.match(/^\s*([a-z-]+)\s*:\s*(\S.*?)\s*$/);
    if (parsed) map.set(parsed[1], parsed[2].toLowerCase());
  }
  return map;
}

/** Every {...} rule (at-rule-nested included) whose selector list contains
 * the sought selector exactly, in source order. */
export function cssRulesOf(source: string, selector: string): Array<CssDeclarations> {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const normalize = (part: string) => part.replace(/\s+/g, " ").trim();
  const rules: Array<CssDeclarations> = [];
  for (const [, selectorText, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectorText.split(",").some((part) => normalize(part) === selector)) rules.push(cssDeclarationsOf(body));
  }
  return rules;
}

/** The LAST rule declaring the property — the equal-specificity,
 * source-order cascade winner for that property (a later rule that does
 * not declare it does not participate). */
export function cssLastDeclaring(source: string, selector: string, property: string): string | undefined {
  for (const rule of cssRulesOf(source, selector).reverse()) {
    if (rule.has(property)) return rule.get(property);
  }
  return undefined;
}
