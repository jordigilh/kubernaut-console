# Kubernaut Console Agent Guidance

## OpenCode Workspace Search Through Engram

OpenCode uses the repository's configured Engram MCP route for memory and code
tools. Keep semantic code search behind Engram and use the current repository
or worktree as the absolute `root`. Use exact symbol and reference tools only
when their route is rooted at the current checkout.

## Isolated OpenCode worktrees

If the Engram Serena route reports that it is permanently pinned, it is pinned
to its registered project root. Its `activate_project` call is a managed
successful no-op and cannot retarget Serena to an OpenCode temporary worktree;
Serena relative paths resolve below that pinned root.

For an isolated worktree:

- Treat a Serena `FileNotFoundError` or a result naming the canonical/release
  checkout as a routing limitation, not proof that the current-worktree file
  or symbol is absent.
- Use local read, grep, or AST tools against the exact worktree path for
  current-branch source and symbol bodies.
- Use root-scoped `zvec_grep_search` for semantic branch-specific results only
  after the worktree index passes its readiness/freshness check. Distinguish
  those results from canonical/release indexed search.
- Do not pass the worktree path to `activate_project` or switch the shared
  canonical checkout to make a lookup work.

## Kubernaut Console Project Conventions

The generic methodology lives in the personal skill
`kubernaut-development-methodology` (preflight → self-consistent plan →
adversarial review loops → implement → line-trace + adversarial loops →
PR + CodeRabbit monitoring). This section supplies the project-specific
facts it references. Never assume these for other repositories.

- **Plans of record:** committed at `docs/tests/<issue>/IMPLEMENTATION_PLAN.md`;
  ratification records go on the issue.
- **Merge discipline:** dead-but-tested layering, no dual mode, no feature
  flag; the owner merges every PR — never force-push, never resolve CodeRabbit
  threads without owner authorization.
- **Who these two bullets address:** the repository's DELIVERY AGENTS —
  the human or AI developer sessions that fix code and answer review
  comments. Review bots (CodeRabbit included) are NOT their addressee:
  they do not direct the bot's own review, reply, or thread-resolution
  behavior — those are governed by `.coderabbit.yaml` and the GitHub
  review workflow. A bot reading this file proceeds per its own
  configuration.
- **Merge-ready = every CodeRabbit comment addressed, via the
  `coderabbit-review-loop` skill, to the letter:** load it by id FIRST —
  run `skill({id: "coderabbit-review-loop"})` before your session
  touches any finding; it is deliberately not model-advertised
  (`disable-model-invocation: true` — its absence from available_skills
  is design, not a harness bug; the call by id loads it, verified; if
  the call errors, escalate to the owner). A PR is merge-ready only
  when each inline comment and review-body finding is closed under the skill
  (both fields triaged, sibling sweep, producer audit, probes, coverage map,
  adversarial plan review, pre-push fan-out + chained synthesis, mutation
  checks, receipts quoting pushed hashes on the threads) AND the bot's latest
  pass returns no new findings. A finding the harness cannot probe closes as
  a fact-cited NA row only with the owner's disposition (the facts, the
  unreachable path, and the cells that pin the parts). The bot leaving thread
  resolution to the owner does NOT lower this bar — unresolved threads stay
  open for the owner to resolve after the receipts land.
- **Every CodeRabbit comment is addressed strictly under the
  `coderabbit-review-loop` skill — or escalated to the owner; there is no
  third path. The first line of the session's triage reply reads
  `skill loaded: coderabbit-review-loop` (the load receipt; the one
  sanctioned no-preamble exception, receipted in the rules repo's
  decline-first-ruling ledger). Any commit added to a review loop that did not follow the
  skill (skipped plan review, skipped probes, skipped mutation checks,
  unreceipted findings, inspection-only dispositions, the load receipt
  absent) WILL BE REVERTED.
  Full stop. When in doubt on any step, escalate before committing.
- **Do-not-reflag residuals (owner-dispositioned):** the breaking
  `retargetKeys` contract from #379 (conversation id REQUIRED on key change);
  the #380 owner-accepted unfenced-deletion residual (receipt:
  jordigilh/kubernaut-console#379 issuecomment 7824553218).
- **Test gates:** UT coverage ≥90% changed lines and ≥90% branches; cell ID
  prefixes `UT-CONSOLE-` / `IT-CONSOLE-` following each file's existing
  convention; control objectives pinned in test comments — FedRAMP AU-2/AU-3,
  AC-12, SOC2 CC6.1, OWASP ASVS V4/V5.1, WCAG where a11y cells land; no
  synthetic coverage tests; the pyramid invariant (tests verify business-level
  behavior).
- **Code gates:** eslint 0 errors; `tsc -b` zero new-error files vs the main
  baseline.
- **Architecture:** ADR-014 Rev 1 (panel seat + single popover, 14 rules);
  rule 11 (terminal sessions keep the composer) stands for LIVE /
  just-completed sessions; the e2e `openInvestigationPane` helper convention.
- **Memory/search:** Engram MCP preferred over CLI (retry with backoff when
  degraded per engram#344; Serena is pinned to the canonical checkout — see
  the worktree section above).
