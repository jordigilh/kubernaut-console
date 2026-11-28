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
