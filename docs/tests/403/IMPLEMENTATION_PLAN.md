# Implementation Plan: #403 global session identity + sign-out in the banner

Slice: promote the session sign-out control from the Chat surface to the
global console banner, wiring the SAME chat history sweep + tombstone +
boundary semantics regardless of the active screen.

**Amendment 1 (gate rounds + PR-508 CodeRabbit pass; posted on the issue).
** Design deltas from the ratified baseline, each traced to its round:

- The chat-surface HOST fully owns the chip's sign-out routing: a mounted
  host means `host.signOut` decides (presented-session handle), else the
  chip's auth-lifecycle fallback — the scoped owner's `handleSignOut`
  carries the click only in the page topology (no host). Rationale: a
  mounted host with a fenced/unpresented surface must never fall through
  to an owner sweep.
- The host's `signOut` projection follows the abandon-ref discipline: the
  dispatch lives in a ref written on every handle report (latest closure,
  never dedupe-pinned, pinned including the dedupe path) and projects
  NULL until the presented pane has a REPORTED visual handle; the
  dispatcher refuses navigation in the close commit gap (RED-observed).
- Identity is the VERIFIED auth principal only; the owner's never-null
  default projection is not one. The visible prefix masks @-bearing names
  (any address shape, probe-verified across five forms; a bare local part
  renders as the name) and empty names to the canonical `Unknown user`
  placeholder; the email stays in the accessible name (PII posture). A
  verified principal with NO usable identity still gets the affordance
  (owner ruling), honestly labeled.
- `AuthLifecycle.invalidate` returns a boolean: false = this tab's local
  cleanup FAILED (phase moved to auth-error with the retry gate) — both
  sign-out paths preventDefault on false rather than navigate away with
  history intact (the PR-508 CodeRabbit Major). Undefined/no-lifecycle is
  success by polarity.
- Test fixtures use the `makeChipAuth()` factory (fresh lifecycle per
  cell; module-level use only where no cell asserts the shared seams).
- The owner-hook's `userIdentity` field was retired with the avatar.
- Cells added beyond §3: UT-CONSOLE-403-007 (host-owns-routing boundary),
  -008 (unverified renders nothing), -009 (empty-name placeholder),
  -010 (@-rule PII masking + local-part negative control),
  -011 (no-identity verified principal placeholder),
  -012 (storage-denied fallback blocks navigation — the failure-parity
  row §3's UT-CONSOLE-403-005 contract promised; restored per the PR-508
  CodeRabbit Major);
  IT-CONSOLE-SURFACE-403-001/002/003/004 (presented projection:
  isolation, latest closure, fence-null, pre-report window, commit-gap
  guard).

## 1. Preflight receipts (origin/main @ d8eebe96)

- Chat-local control: `packages/ui-core/src/components/ChatContainer.tsx:2781-2789`
  — `<a href="/oauth2/sign_out" onClick={handleSignOut}>` avatar with
  `aria-label={\`${user.initials} — sign out as ${userIdentity}\`}`.
- Sign-out semantics live in the OWNER hook, not the presenter markup:
  `handleSignOut` (`ChatContainer.tsx:2204-2226`) is defined inside
  `useChatOwner`'s companion hook and returned at `:2248`; it performs
  `cancelStream()` → `history?.sweepOnSignOut()` → `clearConversation()` →
  `notifyAuthLifecycleChanged("signout-started")` →
  `lifecycle?.invalidate("signout-started")`; a storage-denied sweep throws
  → `event.preventDefault()` + "Unable to clear conversation history…" error.
- The banner is host-supplied: `ConsoleShell.headerActions`
  (`packages/ui-core/src/console/foundation.tsx:34-35`), populated by
  `ConsoleApp.tsx:247-261` with ONLY the theme toggle today.
- Composition: `App.tsx:248` mounts `ConsoleApp` as `KubernautChat` children,
  so a context provided by the chat layer is readable from `ConsoleApp`'s
  `headerActions`. The dock keeps N owners mounted; exactly one presenter
  renders (ADR-014 §1, `ChatContainer.tsx:2651-2655`).
- e2e selector contract: `getByRole("link", { name: /sign out as/i })` —
  `e2e/console-foundation/chat-history.spec.ts:108,158` (Playwright STRICT
  mode: a second matching link FAILS the click). Unit equivalents:
  `ChatOwner.history.test.tsx:319`, `ChatContainer.abandonment.test.tsx:338`,
  `ChatContainer.auth.test.tsx:58,69,86,113`.
- Identity source: `AuthContext` user (`ChatContainer.tsx:281-284`);
  `formatUserIdentity(name, email)`.
- The issue's cited line (1390) is stale; the avatar is at 2781 on this HEAD.

## 2. Design — VARIANT C1 (owner design decision, relayed from the triage
session; pinned pre-ratification)

1. **Chip shape (C1).** A quiet inline identity chip in the `ConsoleShell`
   `headerActions` slot: on-screen text `sre-user · Sign out` — the visible
   principal is the NAME only; the EMAIL IS NOT SHOWN on screen (PII
   posture). The `Sign out` link is a single `<a href="/oauth2/sign_out">`
   whose ACCESSIBLE NAME carries the full existing contract
   `sign out as sre-user (sre-user@kubernaut.ai)` (via aria-label), so
   `getByRole("link", { name: /sign out as/i })` keeps resolving. One click
   from any route. WCAG 1.3.1/4.1.2: the identity + action are carried in
   announced text, not color/initials-only.
2. **NON-GOAL — VARIANT B (avatar + dropdown menu), owner-deferred to a
   post-v1.6 promotion issue.** Migration path when it lands: C1's link
   becomes the menu item; the accessible name moves VERBATIM; the avatar
   TRIGGER must NOT carry the sign-out label (the trigger announces the
   principal; the menu item announces the sign-out contract). This slice
   builds no menu, no dropdown state, no trigger.
3. **Sign-out seam (ui-core).** Expose the active owner's sign-out + identity
   through a context bridged to the shell level, mirroring the existing
   route-bridge pattern (`chat-surface-route-bridge.tsx`): the presenter (or
   dock host for the active pane) reports
   `{ user, userIdentity, handleSignOut }`; `ConsoleApp`'s `headerActions`
   renders the C1 chip consuming it. Absent seam (pre-verification, no
   session) ⇒ the chip renders nothing (the session surface already owns
   the sign-in path).
4. **Chat-local control REMOVED (single global control).** Keeping both
   breaks the strict-mode e2e/RTL selectors (double match). The chat header
   avatar (`:2781-2789`) is deleted; unit cells that query it are updated in
   this PR to query the banner chip (same PR per the issue's "prefer a
   single global control if the suite can be updated in the same PR").
   Note: the retired avatar's label embedded `user.initials`; C1's chip
   drops the initials from the visible text (name only) and the accessible
   name is the `sign out as ${userIdentity}` contract minus the initials
   prefix — still matched by `/sign out as/i`.
5. **Cleanup semantics unchanged (AC-12 core).** The chip invokes the SAME
   `handleSignOut` (sweep + tombstone + `notifyAuthLifecycleChanged` +
   `lifecycle.invalidate`), so cleanup fires from any surface. No new
   sign-out path is minted — the banner is a second handle onto one seam.
6. **Failure parity.** Storage-denied sweep in the chip: same contract —
   prevent navigation, surface the existing error message.

### Threat-model round (auth boundary, pre-implementation)

- Trust boundaries: oauth2-proxy session (server), AF identity, browser
  storage (scoped history), the sign-out fence/tombstone.
- Sign-out entry points (enforcement parity): chat header avatar (RETIRED by
  this slice), banner chip (NEW, same handler), direct `/oauth2/sign_out`
  navigation (server-side; out of scope), BroadcastChannel peer tabs
  (existing #167 semantics untouched).
- Concurrent writers: second tab mid-sweep — existing tombstone semantics
  (`E2E-CONSOLE-167-005`) must hold from the banner path; pinned by an
  acceptance cell. Sign-out while streaming — `cancelStream()` runs first,
  unchanged.

## 3. Acceptance cells (UT-CONSOLE-403-; control objectives: FedRAMP
AC-12, SC-7; OWASP ASVS V3.3; WCAG 1.3.1/4.1.2)

- `UT-CONSOLE-403-001` (RED): the C1 chip renders on a NON-chat screen
  (investigations list) with visible text `sre-user · Sign out` and the
  accessible name `sign out as sre-user (sre-user@kubernaut.ai)`.
  Defect caught: sign-out unreachable outside Chat.
- `UT-CONSOLE-403-002` (RED): banner sign-out fires sweep + tombstone +
  `notifyAuthLifecycleChanged("signout-started")` + `lifecycle.invalidate`
  from a non-chat screen — identical sequence to the retired chat-local path.
  Defect caught: cleanup skipped when the control leaves the chat page.
- `UT-CONSOLE-403-003` (RED): exactly ONE `link /sign out as/i` renders in the
  full console composition (strict-mode parity for the e2e selector).
  Defect caught: duplicate-match breakage from a kept chat-local control.
- `UT-CONSOLE-403-004`: pre-verification (no session) renders NO chip; the
  session surface keeps the sign-in path.
- `UT-CONSOLE-403-005`: storage-denied sweep from the banner prevents
  navigation and shows the existing error (failure parity).
- `UT-CONSOLE-403-006`: the chip's on-screen text contains NO email
  (PII posture; the email lives only in the accessible name).
- Regression guards (must not flip): `ChatOwner.history` boundary cells
  (logout vs abort-listener reactivation), `ChatContainer.auth.test.tsx`
  fence cells, e2e 167-003/005 (sweep + second-tab tombstone) — selectors
  updated to the chip only where the avatar is retired.

## 4. Probes

- RED run of 001/002/003 pre-fix with failure output quoted in the PR body.
- Post-fix: `packages/ui-core` + `packages/standalone` vitest, eslint 0,
  `tsc -b` zero new-error files vs main baseline, coverage ≥90% changed
  lines/branches, live e2e `chat-history.spec.ts` green.

## 5. Gates

vitest · eslint 0 · tsc -b baseline-diff · coverage ≥90% · REFACTOR pass ·
OCR gate loop to convergence (ensemble exit) · push gate at zero actionable
items · CodeRabbit monitored; owner merges.

## 6. Parallel work / merge order

`fix/497-wire-cast-sweep` (issue #497) touches `ChatContainer.tsx`
`statusMetadata` casts (~267-279, ~877-879). This slice edits only the
sign-out/avatar regions, the presenter header, and shell/host wiring;
whichever PR merges second rebases and re-runs its gates at the new HEAD.

## 7. Owner decision points (ratification request)

- **Chip variant: PINNED C1** (owner design decision relayed from the triage
  session): quiet inline chip, `sre-user · Sign out`, accessible name carries
  the full contract, email not shown on screen. Variant B (avatar + dropdown)
  is a NON-GOAL deferred to a post-v1.6 promotion issue (§2.2).
- **A. Single global control (recommended):** remove the chat-local avatar;
  banner chip is the only sign-out affordance. Alternative: keep the
  chat-local control and redirect the suite (higher churn, still one visible
  control per page — the e2e click happens on the chat page, but the unit
  cells mount the presenter directly, so both paths would need shims).
- **B. Chip visibility pre-verification:** render nothing (recommended — the
  session surface owns sign-in) vs an inert identity-only label.
- **C. Dock multiplicity:** the chip binds to the ACTIVE pane's seam (the
  same handle the retired avatar used). Sweeping ALL panes' histories would
  be NEW semantics — out of scope unless ordered.
