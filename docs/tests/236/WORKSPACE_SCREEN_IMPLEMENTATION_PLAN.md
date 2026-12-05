# Implementation Plan: #236 — Investigations workspace screen (relationship-gated)

Ephemeral plan for the workspace route. Originally drafted against #170
under a mismatched premise (#170 is the closed page-lifetime chat-owner
integration); re-tracked as #236, the open issue for this screen. Scope:
the `investigations.workspace` production route (`/investigations/workspace/:rrId`)
and its renderer registration. The chat-owner files
(`KubernautChat`/`ChatContainer`/`PageLifetimeChatOwnerProvider`/scoped MCP
seam), the approvals screens, and the live e2e lanes are other sessions'
territory and are not touched.

## 1. Preflight findings (verified 2026-12-04 against main at `c3e233a` and kubernaut `origin/main`)

| Question | Verified answer | Evidence |
| --- | --- | --- |
| Route exists? | Yes: `P("investigations.workspace", "/investigations/workspace/:rrId")` in `routes.ts`; registered in `registry.ts` screenIds; heading "Interactive workspace" in `screen-content.ts`; `sectionForScreen` maps it to investigations. No renderer entry ⇒ `NotLiveReadyScreen` today. | `packages/ui-core/src/console/routes.ts:40`, `screen-renderers.tsx`. |
| Wire contract for the relationship? | Landed: `GET /api/v1/console/remediation-cases/{rr_id}/workspace` (kubernaut#2763). Envelope `{state, source=remediation-request, observed_at, rr_id echo, verification{outcome: verified\|unverified\|missing, method}, workspace{session_name, phase, created_at} only-when-verified}` with oneOf Verified/Withheld branches; 400/401/403/404/503; `kubernaut_get_remediation_case` capability; operator ClusterRole follow-up pending ⇒ honest forbidden. | `api/apifrontend/openapi/apifrontend-v1.yaml` on kubernaut `origin/main` (`git show`). |
| Console adapter exists? | Yes: `createInvestigationsRead().readWorkspace` in `investigations-read.ts` — strict envelope validation, exact-identity rr_id echo, AC-6 withholding (workspace data on an unverified/missing outcome fails closed), fail-closed malformed handling. Already exported through `createInvestigationsReadService` + `fenceInvestigationsReadService` and wired in the standalone host. | `investigations-read.ts:581-634`; `App.tsx:75`. |
| What does the matrix require of the workspace row? | "Explicit verified authorized relationship only, then one canonical full workspace using the existing chat's eventual shared owner/presenter; dock is a separate decision." G1–G5 remain open; no second chat; a layout mock does not establish a relationship or driver. | `investigation-stage-4-matrix.md` screen/gate matrix. |
| Can the existing chat be embedded in the workspace route? | **Not honestly, today.** The chat is host-mounted once (ChatSlot) and stays mounted hidden on non-chat routes; its owner is not investigation-scoped (the scoped owner identity/session contract is a G5/#168/#184 open gate). Surfacing it inside the workspace route would fake a verified case-scoped conversation relationship. The canonical conversation remains the chat at `/`. | `ConsoleApp.tsx` chat slot; matrix host-contract proposal (unresolved). |
| Fixture fallback for workspace? | **Not authorized.** The #171 readiness amendment (rev 2) authorizes the `FixtureInvestigations` runtime fallback for `investigations.list`/`investigations.case` only. Without the host read, the workspace route keeps the honest `NotLiveReadyScreen`. | `implementation-readiness.md` #171 amendment. |
| New upstream issue needed? | No. The relationship read exists upstream; the conversation-surface gap is a console-side G5 gate already tracked in the stage-4 matrix and #168/#184. No missing wire surface is being faked. | matrix, implementation-readiness interactive-gates table. |

## 2. Scope decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Relationship gating | The workspace screen reads ONLY `readWorkspace(rrId)` through the host-supplied service and renders the recorded context (session name, phase, created-at, verification method) only for a verified outcome on a ready/partial/stale read; read provenance follows the shared read-state presentation on any data-bearing status (AU-6 read honesty, not session data) | The matrix row: explicit verified authorized relationship only. The adapter already enforces exact-identity and AC-6; the screen must not widen it. Unverified/missing render an honest withheld line with zero session data. |
| Conversation surface | Honest not-live-ready note inside the verified workspace view: no second chat is mounted, the canonical conversation stays the mounted chat at `/`, G1–G5 gates named, dock is a separate decision. No chat actions, no RAR in conversation. | Never fake a missing surface (#171 discipline). No qualified scoped chat owner exists. |
| Component placement | Extend `InvestigationsPage` with a third request kind `{kind: "workspace"; rrId}` (new `WorkspaceState`), reusing the existing effect scaffolding: sign-out fence, revalidate refetch, retry nonce, `sameRequest` identity binding, loading-never-stale-data | One investigations module per the #171 structure; identical lifecycle rules as list/case; no new adapter. |
| Renderer registration | Append `"investigations.workspace"` to `consoleScreenRenderers`, returning the page ONLY when `context?.investigations?.read` is present (otherwise `undefined` ⇒ `NotLiveReadyScreen`) | Append-only registry; the #171 fallback amendment does not cover workspace, so the no-service path must not mount `FixtureInvestigations`. `InvestigationsPage`'s internal no-service branch renders `NotLiveReadyScreen` for the workspace route (defensive parity with the registry gate). |
| Back navigation | One "Back to case" link to `/investigations/case/:rrId` via host `navigate` (a static case-route link, correct for direct links — not `history.back()`) | Normal browser semantics; the case screen already links forward. A "continue the conversation" link to `/` was considered and rejected: it could imply the mounted chat is case-scoped, which nothing verifies. |
| Readiness copy | Update `screenReadinessReasons["investigations.workspace"]`: relationship read live via kubernaut#2763; conversation surface not-live-ready (G1–G5, scoped-owner gates #168/#184); dock separate | The current copy says the whole screen is tracked separately (#236) — no longer true once the relationship-gated context mounts. |
| Docs | Add a scoped amendment to `implementation-readiness.md` (#236 workspace route mount); update the stage-4 matrix live-seam paragraph | Register discipline (#171 rev-2 precedent). |

## 3. Files

Modified:
- `packages/ui-core/src/console/investigations-page.tsx` — workspace request
  kind, state, effect branch, `WorkspaceView` (verified context + honest
  conversation note), no-service branch renders `NotLiveReadyScreen` for the
  workspace route.
- `packages/ui-core/src/console/screen-renderers.tsx` — append the
  `investigations.workspace` renderer (gated on the host read).
- `packages/ui-core/src/console/screen-content.ts` — updated readiness reason.
- `e2e/console-foundation/investigations.production.spec.ts` — direct-link
  workspace tests against the mocked contract.
- Docs: `implementation-readiness.md`, `investigation-stage-4-matrix.md`.

No new source files; no adapter changes; no host wiring changes (the
investigations context already reaches every screen through `ConsoleApp`).

## 4. Tests (pyramid: unit/component-heavy, one mocked-browser lane)

Component (`investigations-page.test.tsx`, new `UT-CONSOLE-236-*` block):
- Verified ready read: session name, phase, created-at, verification method
  and provenance render; back link navigates to the exact case route.
- An absent phase renders the explicit "Not yet recorded" marker (same
  honesty as list/case), never a blank.
- Unverified and missing outcomes: honest line, ZERO session data (AC-6 /
  ASVS V4.1 — nothing leaks), no conversation surface.
- Forbidden/unavailable/missing reads: distinct honest states, no data;
  unavailable offers the explicit retry (nonce refetch), never auto-replay.
- Route identity: navigating workspace→case renders loading for the new
  request, never the previous request's plausible data (`sameRequest`).
- Sign-out fence and revalidate refetch are exercised **on the workspace
  route itself** (`request.kind === "workspace"`): `signout-started`
  stores the data-free forbidden outcome; a well-formed revalidate
  refetches the relationship (the fence is now a three-way conditional —
  a regression there is the specific risk §6(b) names).
- No host service: `NotLiveReadyScreen` (synthetic fixture fallback must NOT
  mount on the workspace route).
- No second chat: the conversation surface renders the not-live-ready note;
  no chat components are imported by the module.

Renderer (`screen-renderers.investigations.test.tsx`):
- With the service: the workspace route renders the live screen
  (`data-live`); without it: `NotLiveReadyScreen` (`data-not-live`), never
  the fixture fallback.

Mocked e2e (same spec file, REST surface mocked):
- Direct link `/investigations/workspace/rr-e2e-a` with a verified envelope
  renders the session context and the honest conversation note.
- Unverified envelope: no session data, honest line.
- Exact-identity echo: an envelope echoing a different `rr_id` renders
  missing with zero session data (adapter fail-closed verified at the
  screen level).
- 403/404 fail closed with no data leak; unrouted requests fail closed
  (existing `beforeEach`).
- Read-state note: the workspace read has no `empty` outcome — a
  successful read always carries the verification block, and a state-only
  `empty` envelope fails closed as unavailable in the adapter (missing
  verification). The screen's data-bearing statuses are therefore
  ready/partial/stale only; no `empty` branch exists or is testable
  without fabricating an unreachable adapter output.

Coverage: changed-line measurement (the #171 whole-file discipline for this
shared module): 100% of added lines and 90.4% of added-line branch records
covered; whole-file statements 96.7% / branches 82.5% (the two remaining
uncovered branches — loadMore catch, CaseView optional field — predate this
change);
tests verify business behavior (verified-relationship gating, no leakage, no
fake conversation), tied to FedRAMP AC-6, AU-6 (provenance honesty) and
OWASP ASVS V4.1 — no coverage-only tests.

## 5. Sequence

1. Component changes + component/renderer tests.
2. Renderer registration + readiness copy.
3. Docs (readiness amendment, matrix).
4. e2e additions; `pnpm test`, `pnpm lint`, `pnpm build`, mocked e2e lanes.
5. Adversarial review loop with a reviewer subagent (engram-grounded);
   address; re-run until no new addressable findings.
6. PR to main referencing #236; watch pipeline + CodeRabbit.

## 6. Confidence

**0.82**. The gated surface (relationship read) is landed and already
adapter-validated; the screen pattern has two in-repo precedents (#171
list/case, #173 scope). Residual risks: (a) the honest-conversation-surface
decision is a scope judgment — a reviewer may push for embedding the mounted
chat, which the matrix's "eventual shared owner/presenter" wording and the
G5 gates argue against; (b) `InvestigationsPage` is growing — the third
request kind adds branching that must not disturb the epoch/fence behavior
of list/case; (c) existing e2e heading assertion on the workspace route
changes render path (NotLiveReadyScreen → live screen) and must stay green.

## 7. Plan-review disposition

**Loop 1** (verdict PLAN LOOKS GOOD, 3 minor + 2 nits — all addressed):
(1) the plan now states that the sign-out fence and revalidate-refetch
component tests run on the workspace route itself; (2) an exact-identity
rr_id-echo e2e case was added; (3) the absence of an `empty` workspace
outcome is documented (the adapter fails a state-only envelope closed as
unavailable — a successful read always carries the verification block), with
a code comment instead of an unreachable test; (4) back navigation is
described as a static case-route link; (5) the rejected "continue the
conversation" link alternative is recorded in §2.

**Implementation-review loop 1** (verdict APPROVE, 2 minor + 2 nits):
(1) a 503-unavailable workspace e2e case was added (the no-host-read path
stays component/renderer-level — the production lane wires the read
unconditionally, same as the clusters precedent); (2) the issue identity was
reconciled to #236 canonically across the register, matrix, code comments
and test IDs (#170 is the closed chat-owner integration; this screen is the
open #236); (3) the unreachable `?? "unknown"` fallback matches the file's
existing convention — left; (4) a stale-status verified-read component test
was added.

**Implementation-review loop 2** (verdict APPROVE, 2 minor + 2 nits):
(1) the stale "(#170 owns the workspace route)" comment in ConsoleApp.tsx
was corrected; (2) the docs' verified-only list no longer overclaims
provenance (it renders on any data-bearing status per the shared read-state
presentation — AU-6 read honesty, not session data); the closed #171 plan's
historical present-tense lines and the pre-existing `LiveRequest` warning
were left as history/convention.
