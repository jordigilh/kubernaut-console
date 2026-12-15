# ADR-013: Browser-safe abandonment cancellation for interactive investigations

## Status

Accepted (2026-12-14) — implements [#340](https://github.com/jordigilh/kubernaut-console/issues/340),
the M-4 path decision of the #174 qualification plan, consuming the upstream
contract of kubernaut#2370 (delivered by kubernaut PR #2785, merged
2026-12-06).

## Context

Until now the console released an interactive investigation session only
through two *explicit* operator actions (O02): **Stop** (abort the A2A chat
stream turn) and **Cancel investigation** (`kubernaut_cancel` through the MCP
bridge). When an operator closed the tab or navigated away mid-investigation,
nothing fired: the backend kept the session driven until KA inactivity
reclamation reclaimed it — an up-to-30-minute dead-session window with no
operator-initiated terminal record.

Upstream kubernaut#2370 was built precisely to close this gap
(#84's closing record deferred the console wiring to it). PR #2785 delivered
`POST /api/v1/console/investigations/{rr_id}/cancel`: a body-less,
`fetch(..., {keepalive: true})`-compatible route behind the normal console
auth boundary that needs no MCP session header (AF owns the pooled KA MCP
session keyed by `(rr_id, username)`), is idempotent, enforces the active
driver server-side (`session_active` → 403 with the session unchanged), maps
the no-driver `not_found` to an idempotent 200, and emits the same
cancellation audit event as the explicit MCP cancel
(`delivery: "console_browser_safe"`; AU-2/AU-3, AC-12).

#174 recorded two candidate M-4 paths: wiring this contract, or recording
KA-inactivity reclamation as the qualified path. The decision (recorded on
#340): **wire it.** The risks that made unload delivery unreliable before —
MCP session affinity, wrong-user refusal, already-terminal semantics,
mid-flight teardown of the K8s finalization — are exactly what PR #2785
solved server-side; KA inactivity remains the backend backstop, not the
journey path.

## Decision

**The console fires the upstream route from the `pagehide` handler.**

- `packages/ui-core/src/lib/abandonment-cancel.ts` owns the sender: a
  synchronous, fire-and-forget `POST /api/v1/console/investigations/{rr_id}/cancel`
  with `keepalive: true`, `credentials: "same-origin"`, no body and no
  `Mcp-Session-Id` header. A `Bearer` header is emitted only when a non-empty
  token was prewarmed while the page was alive (ProxyAuthProvider's empty
  token deliberately takes the oauth2-proxy cookie path). Client-side
  idempotency keeps a repeated pagehide to one dispatch;
  the server stays the authority for cross-page retries.
- `useChatOwner` (ChatContainer) registers one `pagehide` listener —
  deliberately NOT `beforeunload`, which fires while a cancelable "stay on
  page" dialog can still veto the leave; a vetoed leave must never have
  already terminalized the investigation server-side — and fires **only on
  abandonment of an active interactive investigation**, using the same gate
  as the explicit Cancel
  action: a live-observed `rr_id`, an engaged investigation, not
  restored-read-only, not terminal, no workflow action taken, not already
  cancelled (and not mid-explicit-cancel — that path owns its own request).
  Responses are not observed: the page is tearing down, delivery is
  best-effort, and KA inactivity reclamation remains the backstop.
- **Sign-out fences the send** (M-7): the handler checks the auth lifecycle;
  once sign-out starts (or the sid is otherwise superseded), a stale identity
  never dispatches.
- **M-6 (no handback for a cancellation-requested session):** when the
  cancellation fires, the rr_id is recorded as `abandonmentCancelledRrIds`
  **inside the scoped chat-history snapshot** (#167 store). A restored
  transcript containing that rr_id renders an explicit
  cancellation-request notice (dispatch is best-effort; the server's record
  is authoritative) and — as before — attempts nothing: restored rrIds stay
  presentation-only (D10), so the `session_replay` handback
  (BR-INTERACTIVE-010) is never attempted for a session the console itself
  requested cancellation for. The record rides the snapshot
  because sibling localStorage keys are removed by the mount-time
  stale-partition sweep; an omitted field on a save carries it through for
  the same conversation, while an explicit array sets or clears it (a new
  conversation keeps its fresh start). The record is written through the
  store's own
  tombstone/closed/size write discipline (`recordAbandonmentCancelled`), and
  both the ref-fed save (when the draft-flush listener runs after the unload
  handler) and the store re-read (when it ran first) are order-independent.

**Distinctness (O02, M-5) is preserved as a first-class property:** Stop
aborts the stream turn only (the session stays active, so a later abandonment
still fires — that is the point); Cancel investigation routes
`kubernaut_cancel` through the MCP bridge; abandonment fires only from the
browser `pagehide` event against the REST route. Three paths, three
evidence trails.

**Non-goals unchanged:** no replay, no resume, no new recovery API, no
automatic prompt/action replay (O02/O03). The explicit Cancel action, the
transcript store, reload restoration (#167) and auth/RBAC are untouched.

## Consequences

- The dead-session window on tab close collapses to a single keepalive
  request, with a server-side cancellation audit event instead of a silent
  reclamation record (AU-2/AU-3).
- The wrong-user refusal test gap on the #2370 route (kubernaut#2840,
  test-only) is referenced, not blocking: the M-10 adversarial cell already
  has KA-side evidence; a route-level UT can be added upstream.
- Deployments without the upstream route (older AF) fail closed upstream
  with 404/503 — the console ignores responses, and KA inactivity
  reclamation still applies, so an old backend is a graceful degradation,
  not a break.
- A JS-dispatched `pagehide` in tests exercises the real listener; live-lane
  M-4 evidence for the #339 journey re-validates the full loop on a real
  browser (out of this change's scope).
