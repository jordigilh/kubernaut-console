# Implementation readiness and source boundaries

This is a public requirements/readiness register, not a private findings report or a claim that live integration has passed. Revalidate current source and requirements before coding. The inspected console baseline was `caac5a796ad19398e2b37dae03576dd313701b71`; references to existing symbols identify reuse opportunities, not authorization to call tools or expose all returned data.

## Private implementation-risk companion

Maintainer-held evidence contains additional implementation context for decision consistency/attribution, auth/logout isolation, browser-state ownership and driver-recovery limits. It is worth preserving and is intentionally not published here. Obtain the relevant private companion before implementing or qualifying those affected boundaries; if unavailable, ask the maintainer rather than treating missing evidence as a resolved gate. Pure visual work can use the public specification without receiving unrelated private material.

The public DDs remain authoritative for UX and required acceptance outcomes. The companion supplies supporting technical findings/reproductions, not permission to change accepted behavior or bypass current-source verification. Do not post its details, access links, raw reports or operational metadata in a public PR/issue. Secret/unlisted links are not access control; use maintainer-approved private storage and follow the security policy.

## First slice: independent RAR review

The name-based first slice is wired live in the console (#163) against the landed upstream contract (kubernaut PR #2589): name-based discovery/detail/decision with the bounded parent-evidence projection. Typed, paged, redacted audit-event evidence and wire-level reviewed-content binding remain deferred upstream; the console marks them not-supplied rather than substituting.

Reuse existing structured MCP RAR list/detail/decision surfaces, shared auth/fetch/access checks and the `@kubernaut/ui-core` public boundary where applicable. Ordinary user-facing Approve/Deny maps to wire `Approved`/`Rejected`. Do not use an agent prompt, require an existing investigation, or emit workflow/parameter overrides to perform an independent decision.

| Contract | Required qualification before live delivery |
| --- | --- |
| Discovery/detail | Supply authoritative request/parent/target/source/deadline and recorded decision context with unknowns/provenance explicit. Do not infer mock filters, totals, paging or target/source enrichment from a compact list DTO. |
| Related evidence | Typed, redacted, RAR-scoped evidence with bounded paging/completeness and a narrow reviewer grant. Browser joins or general audit privileges must not substitute for this contract. See [upstream #2565](https://github.com/jordigilh/kubernaut/issues/2565). |
| Decision consistency | Authoritative pending/deadline/permission checks, reviewed-content binding, conflict handling and preserved accepted attribution. Prove through the real integration boundary; client disabled buttons are insufficient. See [upstream #2564](https://github.com/jordigilh/kubernaut/issues/2564). |
| Optional detail | Exact workflow ID/version; separately authorized definition/audit reads. Failure to retrieve optional evidence does not gate either decision on a readable authorized valid pending RAR. |
| Unknown write result | Reconcile by read before another write. HTTP success or a local state update is not authoritative decision evidence; no automatic decision replay. |

The RAR recommendation requires workflow ID/version. Current Console `ApprovalRequest.recommendedWorkflow` carries that pair when present; the separate interactive `WorkflowOption` needs a qualified version projection. A source type, field name or current catalog entry does not establish the approved versioned-detail read. Never match by name/latest/first record or infer genuine parameters from RCA scope.

The existing approval component/handlers provide presentation and direct MCP patterns, but independent review must not depend on chat messages, the originating browser or display-name attribution. Preserve public component consumers while moving new-console discovery and RAR-derived presentation outside conversations.

## Interactive integration gates

| Gate | Required source-to-UI parity |
| --- | --- |
| G1 — lifecycle/channels | Separate RR/case, task and transport state; preserve idle/wait/discovery/interruption/terminal, retained findings, same-case reconnect semantics and late/stale updates. Timestamp presence alone proves neither completion nor ownership. |
| G2 — clocks/verification | Qualify execution/watch/verification-observation/receipt/deadline clocks independently. Preserve all step names/status/details/retries and missing/invalid/zero/final timing. Cumulative elapsed is not a per-step duration; window expiry is not pass/recovery. |
| G3 — public content | Safe semantic projection, bounded announcements and all structured/generic RAR-derived narration outside chat. Type allowlisting or text-node rendering alone is not semantic redaction. No raw reasoning/tool payloads. |
| G4 — authoritative fields | Immutable original source, independently qualified target scope, exact workflow ID/version, genuine parameters and same-RCA partial/missing metrics. No borrowing scope, latest joins or unknown-to-zero coercion. |
| G5 — actions/ownership | Supported actions/guards/destinations, stable operational owners above the presenter, scoped validated browser history/drafts, auth/source/session invalidation and logout fencing. No view-change sends/cancels or cached-text-as-live-driver recovery. |

Reuse existing A2A/MCP/SSE parsers/auth/error behavior rather than introducing another transport. Keep browser owner, MCP session, A2A context/task, RR and backend driver identities distinct. Presenter changes must not dispose operational owners or silently initiate operations. Response Stop and RR Cancel are explicit separate actions.

The accepted offline studies are not full React renderer parity. Preserve Markdown/plain fallback, early/missing RCA, pending/empty/many/ruled-out/no-recommended workflow states, recovery/alignment/divergence, countdown/alternate confirmation, action-taken guards and error paths, plus new-conversation/history/draft behavior. Disabled mock controls are not implemented actions.

## Other screens and deferred work

Inventory, registry, policy, general audit, settings and overview require authorized sanitized projections and honest freshness/paging/unknowns. Schema/filter presence is not a browser grant, global health/count API or runtime qualification. Execution/application/assessment/effectiveness/signal/recovery remain distinct; the browser does not compute overall effectiveness.

The [Stage 5 workflow fixture wave](workflow-stage-5-fixtures.md) provides
five isolated source-only synthetic views, not production routes or qualified
live reads. The [scope fixture wave](scope-stage-5-fixtures.md) likewise
covers Overview, Managed Resources and Clusters only as synthetic
presentation — except that the Clusters registry screens are mounted at the
production `/clusters` routes with synthetic labeling and fail-closed read
states per #112 ([ADR-012](../../adr/012-clusters-page-scope.md), pending
design-owner sign-off). The [governance fixture wave](governance-stage-5-fixtures.md) covers Policies &
Audit and Administration as synthetic presentation only. Live contracts and
acceptance for all Stage 5 screens remain open, with one scoped exception: the
#113 Workflows catalog (`workflows.catalog` and `workflows.detail` only) is
mounted on its production routes reading the kubernaut#2751 REST contract
(merged upstream as kubernaut#2752) through the host auth seam
(`createWorkflowsRead`, the same reverse-proxy seam as the #114/#112 reads),
failing closed to unavailable or forbidden where the endpoint or capability
is absent, under the terms recorded in
[workflow-stage-5-fixtures.md](workflow-stage-5-fixtures.md#113-workflows-catalog-production-mount-scoped-amendment-rev-4);
it authorizes no other fixture-backed or contract-backed mount. Two further
scoped exceptions follow the same terms: the #172 Managed Resources routes
(`resources.list`/`resources.detail` only) mount reading the kubernaut#2584
managed-resource inventory contract, and the #173 `governance.policies` hub
and `policies.scope` routes mount reading the kubernaut#2584 policy-scope
contract; the read-bearing screens fail closed to their honest
unavailable/missing states until those endpoints deploy (the hub links the
reads and applies no read or topology gate of its own, while the policies
access gate still applies)
([scope](scope-stage-5-fixtures.md#172-managed-resources-production-mount-scoped-amendment-rev-1),
[governance](governance-stage-5-fixtures.md#173-policies-hub-and-scope-policy-production-mount-scoped-amendment-rev-1)).
`policies.context`
mounts reading the kubernaut#2772 contract, and `administration` plus the
settings screens mount purpose-built production screens that fail closed
honestly where no qualified read exists; no fixture data is presented as live
on any production route.

### #171 Overview production mount: scoped amendment (rev 1 — superseded by rev 2 below)

> **Rev 2 note:** the rev-1 delivery (a dedicated `OverviewReadOutcome` host
> seam with a pending-upstream-contract state and no host read wired) was
> superseded the same day by the design-owner composition ruling; only this
> note is retained as the decision trail. The shipped behavior is rev 2.
> The rev-1 preflight finding stands — no upstream overview read contract
> existed, and the complete kubernaut main console read surface was
> policies/context, policy scope, managed resources, workflows, audit
> lifecycle, clusters, remediation cases and executions — which is what
> motivated the composition ruling recorded in rev 2 and in N05.

**Rev 2 (composition, same day):** the dedicated-seam design above was
superseded by the design-owner composition ruling — no new overview API
(kubernaut#2813 closed not-planned; kubernaut#857 deprecated). The
Overview's recorded-work tile now consumes the kubernaut#2763 case-list
read through the same host-injected investigations service the
/investigations screens use (including its service-level auth fence):
server rows render verbatim with provenance and explicit not-recorded
markers, the loaded page is never a total, exact-identity case links only,
no client-side attention filtering, and no counts/KPI/health claims.
Without a host service the honest not-live-ready state renders — no fixture
presentation and no retry against nothing. Its explore surface is
navigation only and topology-honest (#226 gate: managed resources whenever
granted, clusters fleet-only, unknown names its unknown availability; local
mode fabricates no cluster context per the #263/PR #266 no-token cluster_id
model). Retry is offered only for unavailable outcomes (service-declared or
a failed read, matching the cross-screen investigations/settings contract)
while a service is wired — never for denied/missing, and never when no
service is wired. The N05
landing gate is satisfied by this composition; the route switch itself is
a separate decision.

### N05 landing route switch: scoped amendment (rev 1)

The route switch itself is this scoped change, separate from the #171
composition (which stays closed). The production route table now resolves
`/` to `overview` and `/chat` to `chat` (the chat's own destination, per
N05's contemplated shapes). The pre-N05 `/overview` path is retired with a
hard 404 exactly the way #233 retired `/policies/approval` — no alias, no
redirect — so every path keeps one deterministic exact-match meaning and
`formatConsoleRoute("overview")` emits the single canonical `/`.

Scope and invariants, all verified by tests:

- **Chat pipeline untouched (O01/O02):** the chat still mounts only after
  App-level verification (#163) through the same host slot; a view change
  keeps hiding it, never disposing it — no second transport, no iframe. The
  shell header Chat link points at `/chat` (formatted via
  `formatConsoleRoute("chat")`), so the conversation stays reachable in one
  interaction from every route, with the plain-click/new-tab semantics
  preserved.
- **Landing honesty (AU-6/AC-6, N03):** the landing is the Overview for
  *verified* sessions. While the chat slot is empty (pre-verification), the
  landing route renders the session surface (`LiveApprovalsSessionState`)
  with its sign-in path — the same surface `/chat` renders — never the
  Overview with data. Once verified, the Overview renders through the
  existing renderer with the #249/#252 session fence and the #171
  service-level auth fence plus tile-level cross-tab sign-out subscription
  unchanged. N03 presentation visibility is never authorization; the
  Overview's own access gate is untouched.
- **Exact-match semantics (ASVS V4/V14 fail-closed):** unknown and retired
  paths 404 honestly; Back/Forward, direct links and new tabs keep normal
  browser semantics on both `/` and `/chat`.
- **A11y contract:** route-change focus management is unchanged; the
  production device-matrix lane re-proves focus-on-route-change from the
  landing and tabbability/reflow on `/chat`; hidden-chat tabbability and
  routed-screen reflow stay proven on the routed screens (`/workflows`),
  and the production overview spec proves the chat slot is attached and
  hidden on the landing itself.

Coverage: UT (route resolution incl. the retired path, hook resolution,
ConsoleApp landing/chat/session-surface composition at `/` and `/chat`,
one-interaction return path without remount) and the production e2e lane
(post-login landing, chat reachability, Back/direct-link semantics,
retired-path 404, fail-closed read honesty on the landing). The
unverified-landing invariant (session surface, never the Overview with
data) is proven at UT level with the exact fenced/verifying snapshot
shapes; the production lane has no session-mock seam (no oauth2 proxy
fronts it), so it is not re-proven there.


PR #246 (the #234 wiring, consolidated over the #243 landing) adds two scoped
addenda to the `policies.context` mount: (1) adapter hardening — semantic
calendar/clock validation of every RFC 3339 timestamp field (impossible
dates, hours/minutes/seconds and timezone-offset bounds), uri-reference
shape validation of evaluation case links, a server-declared state-only 200
body (`forbidden`/`unavailable`/`not_found`) is believed about its own state
after the envelope identity consts instead of degrading to a generic
invalid response (`empty` keeps the full-envelope path per the frozen
single-200 schema), and a body read that crosses the deadline reports the
honest timeout; (2) the source-only fixture lane
(`console-foundation-browser.tsx`) gains a `policy-context` live view so the
cross-stack page+adapter journey is covered by mocked e2e in both lanes,
not only the production lane.

### #171 Investigations production mount: scoped amendment (rev 2)

The kubernaut#2757 read contract landed as kubernaut PR #2763 (REST console
reads behind consoleReadChain). The Investigations production routes
(`investigations.list` and `investigations.case` only) now read it directly:
`GET /api/v1/console/remediation-cases` (paged list, conservative has_more,
opaque cursor, no total), `GET .../{rr_id}` (typed case with spec-sourced
alert scope, lifecycle and mutation-only attribution; degraded DS enrichment
is partial) and `GET .../{rr_id}/workspace` (verified relationship; session
data only when verified). The scoped same-origin MCP seam these screens used
interim was deleted with its session module. Two surfaces remain open and
render explicit not-supplied markers: related-record projections
(kubernaut#2565/#2589 follow-ups) and the operator
`kubernaut-console-reader` ClusterRole update (tracked cross-repo follow-up;
until it ships, installs without the capability grant fail closed to an
honest forbidden state). The fixture-fallback mount terms of rev 1 are
unchanged, still pending design-owner sign-off.

The #171 work wires the Investigations production routes (`investigations.list`
and `investigations.case` only) to the landed kubernaut typed MCP reads
(`kubernaut_list_remediations` / `kubernaut_get_remediation`) through a
scoped same-origin MCP client, with the honesty rules recorded in
[investigation-stage-4-matrix.md](investigation-stage-4-matrix.md) and
`docs/tests/171/IMPLEMENTATION_PLAN.md`: loaded page never a total, verbatim
server phases, explicit not-supplied markers for alert scope and lifecycle
joins, exact-identity case reads, no workspace affordance, and fail-closed
read states. Missing surfaces (typed case lifecycle/attribution read, RR-list
provenance/paging, verified workspace relationship) are tracked in
[kubernaut#2757](https://github.com/jordigilh/kubernaut/issues/2757).

When a host does not supply the live read, the routes mount the Stage 4
`FixtureInvestigations` synthetic preview as a **clearly-separated runtime
fallback**: synthetic-labeled, fail-closed, upstream-issue linked, never
presented as live-ready. This fallback mount is authorized by the #171
dispatch directive quoted in that work's PR description ("If a needed surface
does not exist: do not fake it … keep fixtures as a clearly-separated runtime
fallback with the issue linked, and land that state") and reconciles with the
"synthetic screens are presentation evidence only" boundary through that
labeling; it is recorded here **pending design-owner sign-off** (ADR-012
pattern). The standalone host wires the live read unconditionally, so the
fallback is reachable only for hosts that do not. If design ownership rejects
the sign-off, the fallback swaps to the honest not-live-ready state — a
one-line change in `investigations-page.tsx`.

### #236 Investigations workspace route: scoped amendment (rev 1)

The `investigations.workspace` production route
(`/investigations/workspace/:rrId`) now mounts reading the same
kubernaut#2763 workspace-relationship read (`GET
.../{rr_id}/workspace`) through the host-supplied investigations service.
It is relationship-gated per the stage-4 matrix row: the recorded session
context (session name, phase, creation time, verification method) renders
only for a server-verified outcome — read provenance follows the shared
read-state presentation on any data-bearing status (AU-6 read honesty, not
session data); unverified,
missing, denied and failed reads render their honest states with all
session data withheld (AC-6), and the route never reads the case record or
another record as a substitute. The interactive conversation surface inside
the workspace renders an explicit not-live-ready note and mounts no second
chat: the one-canonical-full-workspace layout waits on the existing chat's
shared owner/presenter becoming investigation-scoped (G5 host contract,
#168/#184), and the dock is a separate decision. Without the host-supplied
read the route keeps the honest not-live-ready fallback — the #171
fixture-fallback amendment (rev 2) covers the list and case routes only and
is not extended here. No new upstream surface is required or faked; the
conversation-surface gap remains tracked in the stage-4 matrix gates.

### #238 Workspace conversation surface: scoped amendment (rev 4 — deployed flip track assigned to #310; mechanism record of revs 1–3 below)

> **Rev 4 (2026-12-14): deployed flip + acceptance track assigned to #310.**
> The deployed-lane flip is verified under
> [issue #310](https://github.com/jordigilh/kubernaut-console/issues/310)
> (runbook and evidence record: `docs/tests/310/`): the programmatic flip
> evidence landed 2026-12-14 (workspace presents the live conversation for
> the server-verified case; G5 zero-send navigation; the cross-case
> distinct honest line) against the kept deployed-lane snapshot (the
> issue-#310 handoff records host access and provenance); the owner's manual
> acceptance pass (reload, cross-tab sign-out fencing, session rotation)
> remains the issue's open half:
> the console image for the deployed stack is produced by a **head-build
> spike** from main HEAD (`ccde7ea`, containing the PR #308 wiring) rather
> than awaiting an RC — RCs are blocked on pending pre-RC issues, and the
> spike validates the exact path a future RC takes (decision record:
> issues/310#issuecomment-7711599415). The spike is a build-path
> validation, not the CI artifact: the runtime stage's `dnf -y upgrade
> --refresh` makes it non-byte-identical to a CI build of the same commit.
> The upstream stack images are fetched as upstream CI prebuilts
> (kubernaut main run 49369782014; provenance in the #310 evidence doc).
> Deployed acceptance evidence (same-principal reload, cross-tab sign-out
> fencing, session rotation, G5 no-replay) is claimable only from the
> deployed lane; mock/local-dev/live-e2e lanes keep the honest not-live
> note unchanged (AC-3 of #310). Formal release pending: until a console
> release containing PR #308 ships, non-spike deployments keep the honest
> not-live note. Rev 3 text below is the mechanism record.

The conversation surface of `investigations.workspace` lands **behind a
runtime gate** (owner direction, this issue's open scope decision): the
wiring is complete, but the conversation presents only when the host
supplies a **qualified per-case scope binding** for the exact requested
rrId through the new `workspaceConversation` host seam. The console
never fabricates qualification — absent binding, mismatched rrId,
unpopulated scope fields, a non-ready chat surface (D9) or a live
conversation bound to a different case all fail closed to the honest
note or a distinct honest line (never another case's transcript; AC-6 /
ASVS V4). Mechanism per the parity inventory F7: the chat's shared
owner stays mounted above the console children (one McpClient, one
stream, one draft); only the `ChatPresenter` is route-scoped and moves
between the `/chat` slot and the workspace conversation region
(presenter swap is render-only — no send, cancel, reconnect or dispose
on navigation; drafts and in-flight updates survive within the page
lifetime). No second chat instance can exist: mounting is
`WorkspaceView`'s decision alone and the slot's read-free superset
predicate can only suppress more, so the only divergence direction on
an anomaly is zero presenters. The verified chat surface keeps its own
D9 phase surfaces in the slot; sign-out and principal change fence
through the chat's existing invalidation pipeline. The gate is ruled
OPEN (owner decision record on #294: issues/294#issuecomment-7623032648,
owner-confirmed 7623538810) on the landed shared-owner architecture and
the #168/#184 binding authority — and the **standalone host wires the
seam** (rev 3, the CodeRabbit-reviewed refinement of PR #308's rev 2):
the console composes inside the chat owner, and `App.tsx`'s
`ChatSessionBoundConsole` wrapper derives the binding from the **live
chat owner's verified identity/session** — the `AuthContext` user
inside `KubernautChat` children, the same principal/session pair that
keys the scoped owner — through the fail-closed
`qualifiedWorkspaceConversationHost` factory
(`console/workspace-conversation.ts`). Deriving from the entity that
PRESENTS the conversation makes the binding session ≡ the mounted
owner's session by construction, eliminating the divergence class the
review found (an approvals-only re-verification can rotate the
approvals session's sid while the chat owner still presents the prior
session's conversation; an approvals-derived scope would mislabel it —
rev 2's derivation was replaced for exactly this reason, and the
PR-only `getSessionUser()` access is gone). Qualification is honest,
never fabricated (G1): a binding is supplied only when the chat's
verified user carries a real server session id; the
mock-user, local-dev and live-e2e identities (no server session) keep
the honest not-live note — which keeps the production-entrypoint e2e
lane's honest-note assertions truthful. Per-case authorization is
asserted by nothing here: the case comes from the route, is echoed
verbatim (never a cross-case binding), and the workspace's own #236
verified-relationship read gates presentation; the `driver` scope token
names the per-case workspace relationship (provenance label, not a
driver lease claim; O02). Lifecycle: the binding follows the chat
owner's own — sign-out and principal/session replacement withdraw it in
the same re-render that re-keys the owner (rotation) or degrades the
surface (invalidation); the approvals session's role is
ConsoleApp's existing #249 layer-2 gate, applied like every other
host-injected live read: an AUTH-caused approvals fence withdraws the
binding in ConsoleApp (workspace fails closed to the honest note while
the chat owner remains mounted), and an incarnation-only fence keeps it
supplied per the documented reads-continue policy. A principal
divergence (approvals re-verified as P2 while the chat owner still
presents P1's conversation) is accepted and mirrors the /chat slot's
own pre-existing behavior (#163: the chat owns document-level auth
handling; its next invalidation withdraws both) — a console-side veto
would withhold a truthfully-labeled conversation and reintroduce
approvals-derived scope. Flipping the deployed gate now requires only
a console release; deployed/cross-user/real-oauth2 acceptance evidence
remains its own lane per the stage-4 evidence boundary. "No console
reissue" applies to hosts that already supply the binding; the
console-side seam contract is unchanged. The #236 tests and their honest
states are unchanged. The dock remains a
separate decision; ADR-011's retiring rows are not reintroduced.

### #294 Legacy chat path removal (ADR-011 completion)

The deprecated standalone interactive chat path is deleted (mechanical
per ADR-011, on the #238 gate opened by the project-owner ruling —
decision record: https://github.com/jordigilh/kubernaut-console/issues/294#issuecomment-7623032648;
owner-confirmed 2026-12-11: https://github.com/jordigilh/kubernaut-console/issues/294#issuecomment-7623538810;
the
shared owner/presenter code landed; the standalone host's wiring of the
`workspaceConversation` seam was open per §#238 at deletion time — it
lands under §#238 (rev 3 mechanism record; the section is now rev 4): the public `ChatContainer`
standalone entry and its legacy `ChatOwnerProvider` (no-session,
tab-global `sessionStorage` persistence), the public no-argument
`useChat` with `loadMessages`/`saveMessages`, the five tab-global keys
(`kubernaut-console-messages`, `kubernaut-console-context`,
`kubernaut-pending-context`, `kubernaut-console-phase`,
`kubernaut-console-workflow-resolved`) and the startup
`clearConsoleSessionState` sweep in `App.tsx`/`KubernautChat` are gone;
no reader or writer of those keys remains, and residual data in them is
never bound to a fresh owner (fail-closed isolation, asserted at
unit and mocked-e2e level). This is a breaking change for external
consumers of `@kubernaut/ui-core` (announced in the CHANGELOG; no
in-repo consumers remained). The production
`KubernautChat` → `PageLifetime`/`ScopedChatOwnerProvider` →
`ChatPresenter` pipeline, the #167 scoped history store and the
conversation-surface seam are unchanged; per-owner phase/workflow
latches move to in-memory session-seam slots in `lib/session-state.ts`
with identical behavior. The parity inventory records F1 retired.

Parameter editing/#2570/V8 remain deferred. A core parameter override and interactive driver-bound selection are not interchangeable with independent RAR approval. No parameter editor, new transcript store, replay/resume API, platform write, role/credential management or operational probe is authorized by this documentation.

Select an explicitly authorized implementation slice, register its actual requirement/test mappings and resolve applicable contracts before wiring live actions. Source-only frontend components/tests may use clearly separated typed fixtures while upstream contracts are unresolved, but must not be presented as live-ready. Real-device/virtual-keyboard/AT, alternate-browser, cross-user and deployed acceptance need their own evidence.
