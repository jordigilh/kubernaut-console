# OCR Review Loop — PR 5 (#413) coverage map (coderabbit-review-loop skill)

> Applied retroactively to the four findings of the OpenCodeReview pass on
> `origin/main..HEAD` (run `dbe0db59`, 6 files reviewed). The findings are
> threadless: both carriers are the finding `content` (the Issue field) and
> the `suggestion_code`/`thinking` (the Prompt-for-AI-agents field). Each
> row: requirement | code location | probe or evidence | observed result.

## Finding 1 (low, maintainability) — cross-export card dependency

**Issue field (verbatim):** "The administration grid's cards rely on the
unscoped `.kn-console-card` vocabulary defined in policies-page.css ('one
definition, every mount'). That works for the standalone bundle, but
package.json exposes each stylesheet as an independently consumable export
entry — a host importing only `@kubernaut/ui-core/styles/administration-page.css`
(without policies-page.css) gets the grid with completely unstyled cards.
Consider either documenting this co-import requirement here (or in the
export map), or moving the shared card definition into the shell sheet
(foundation.css / console-foundation.css) that every per-screen entry
already presumes."

**Prompt field:** the suggestion is the second alternative (hoist to the
shell sheet).

| Requirement | Location | Probe/evidence | Observed result |
| --- | --- | --- | --- |
| Card definition reachable from every export consumer | `foundation.css` `.kn-console-card` (hoisted from `policies-page.css`) | `governance-family.css.test.ts` pin: foundation defines the block; all four governance sheets + the three final sheets `not.toMatch(/\.kn-console-card[\s,{:]/)` | vitest green (32 tests incl. both pin files) |
| No per-sheet re-declaration (sibling sweep: hub, context, scope, audit, resources, administration, settings) | same pin, 7-sheet loop | pin run | green |
| Stale prose referencing the old home | `administration-page.css` header, `policies-page.css` header, `policy-context-page.css` header, `final-screens.css.test.ts` comment | grep for "policies hub sheet's shared" / stale refs | only current-home references remain (the conformance round's third site, policy-context-page.css, folded in) |

## Finding 2 (low, maintainability) — root-note margin rhythm

**Issue field (verbatim):** "Minor rhythm inconsistency: the settings sheet
sets `margin: 1rem 0 0` on the root-level selector `.kn-console-settings >
p:last-child` … but the access screen's outer no-credential note IS a
direct child of `.kn-console-screen`, where the shell grid already supplies
`gap: 1rem` … Consider splitting the two selectors so the root-level one
inherits the same gap-driven spacing as administration-page.css."

**Sibling sweep:** every annotation selector across the eight family sheets
audited for the grid-child + margin class. One sibling found:
`audit-screen.css` section-level notes (`> p[role="note"]`,
`.kn-console-requested-reference`) are grid children with
`margin: 0 0 0.75rem`.

| Requirement | Location | Probe/evidence | Observed result |
| --- | --- | --- | --- |
| Settings root note margin: 0 (split selectors) | `settings-screens.css` (two rules) | `final-screens.css.test.ts` pin on both margin values | green |
| Audit sibling fixed (same class) | `audit-screen.css` note rule `margin: 0` | `governance-family.css.test.ts` pin | green |
| All other margin sites are non-grid flow (executions live-block/panel notes, investigations notes, scope/resources list wrappers, policy-context/settings in-read notes) | sweep receipt | `rg` audit above | verified: each is inside a read panel or list wrapper, normal flow |

## Finding 3 (low, maintainability) — annotation-block duplication

**Issue field (verbatim):** "The annotation treatment … is redefined
verbatim in this sheet, settings-screens.css and resources-page.css …
Consider hoisting the annotation block to a shared class … — or, if the
per-screen independence is deliberate, documenting that this treatment is
intentionally duplicated so future screens copy the canonical block from
one place."

**Disposition: ACCEPTED (with reason) + DOCUMENTED IN CODE.** The
per-sheet duplication is deliberate: each per-screen export entry is
independably consumable (finding 1's premise), and the annotation
selectors differ per screen (`> p:last-child` in panels, classed notes,
role-attr notes) so a shared class would require markup churn across every
screen — out of #354's presentation-only scope. The fresh-eyes round
(finding-grounded pass) required the documentation to live IN THE CODE,
not only in this plan: the three new sheets' annotation comments now state
the intentional duplication and point here. The token-bypass pins in every
sheet mechanically contain token drift.

| Requirement | Location | Probe/evidence | Observed result |
| --- | --- | --- | --- |
| Duplication documented in code as deliberate | `administration-page.css`, `resources-page.css`, `settings-screens.css` annotation comments | comment text citing this doc | present (grep) |
| The two settings blocks stay identical except margin (the fresh-eyes max-drift shape) | `final-screens.css.test.ts` equality pin | pin run | green |
| Token drift contained | token-bypass pins in all sheet pin files | pin runs | green |

## Finding 4 (medium, maintainability) — AU-2/AU-3 demarcation inversion

**Issue field (verbatim):** "The `.kn-foundation-read > p:last-child`
selector also captures the access screen's display-fields paragraph
(settings-screens.tsx line 117 …). That paragraph mixes recorded content
(the actual display name and email values) with the qualification sentence
… Either scope the annotation styling to a dedicated class on the closing
qualification note only …, or split the display-fields values from the
disclaimer in the markup so only the disclaimer carries the annotation
treatment."

**Prompt field:** the second alternative (split the markup).

**Sibling sweep:** every `> p:last-child`-treated paragraph across the
family checked for mixed values+qualification: policy-context visibility
note (pure qualification), settings console persistence note (pure),
administration disclaimer (pure). The access display-fields line was the
only site mixing RECORDED IDENTITY-EVIDENCE values with a qualification —
fixed. The conformance round corrected this row's earlier "pure" wording:
three attr/classed note sites DO mix a value with qualification —
`executions-page.tsx:991` (partial-state message),
`:1040`/`:1053` (unopenable-reconstruction ids + reasons),
`audit-screen.tsx:166` (correlation id in the no-lifecycle line) — and are
receipted as design-defensible: they are failure/query-reference
paragraphs where the value is part of the failure being qualified, not
recorded identity evidence being demoted to annotation (the finding's
class). `settings-screens.tsx:116` ("Trusted capabilities: Unknown — …")
mixes a value with a qualification but receives NO annotation treatment
(not last-child), so no inversion occurs.

| Requirement | Location | Probe/evidence | Observed result |
| --- | --- | --- | --- |
| Values and disclaimer are separate paragraphs | `settings-screens.tsx` (split + comment) | `final-screens.css.test.ts` pin: values-p regex, disclaimer-p regex, `not.toMatch` on the merged form | green |
| Existing tests keep asserting both facts | `administration-settings.test.tsx:134/:141` | vitest run | green |
| No other mixed-value annotation sites | sweep receipt above | rg + read | verified, one site (fixed) |

## Pre-push review topology — round records

**Fan-out 1 (parallel, fresh context):**

- **Finding-grounded fresh-eyes** (raw findings + cumulative diff only):
  findings 1/2 verified satisfied with no new edges (state rendering,
  e2e/test assertions, cascade all checked). Two actionable items: (i) the
  stale `administration-page.css` header referencing the pre-hoist card
  home — fixed in this working tree (the committed diff predated the fix);
  (ii) finding 3's documentation lived only in this plan, not in code, and
  the settings sheet's two verbatim-except-margin blocks were the
  max-drift shape with no cross-block pin. Fixed: in-code
  deliberate-duplication comments (three sheets) + the cross-block
  equality pin. Its noted non-defect (the export dependency moved to
  policies-page.css-only consumers) is accepted: the shell sheet is the
  documented prerequisite for ANY screen styling, so no supported
  composition regressed.
- **Conformance reviewer** (plan-vs-implementation): running; its report
  folds into the chained synthesis below.

**Chained synthesis:** the union of the fan-out findings plus the fix
shapes, resolved as follows — (1) the uncommitted-OCR-layer finding is
this loop's own sequencing (the fixes precede the push by design; the
commit below is the closure); (2) the third stale-prose site
(`policy-context-page.css:3-5`) is fixed and the F1 sweep row corrected;
(3) the F4 sweep row's "pure" overstatement is corrected with per-site
receipts (three attr-note sites receipted as design-defensible
failure-reference paragraphs, not identity-evidence demotion); no
second-order interaction found across the fix shapes (the hoist, the
margin splits, the markup split and the documentation touches are
disjoint surfaces, and the pins re-ran green after each).

## Gates (run after the loop's fixes; receipts)

- ui-core vitest 2940 passed; standalone vitest 140 passed; lint 0 errors;
  `tsc -b` parity with main; checker self-test 43 OK; hook contract
  shipped 26 / pending 0; production e2e 110; foundation e2e 71;
  standalone+accessibility 21.
