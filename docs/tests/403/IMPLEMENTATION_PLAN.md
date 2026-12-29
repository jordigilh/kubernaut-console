# Implementation Plan: #403 global session identity + sign-out in the banner

Slice: promote the session sign-out control from the Chat surface to the
global console banner, wiring the SAME chat history sweep + tombstone +
boundary semantics regardless of the active screen.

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

## 2. Design

1. **Sign-out seam (ui-core).** Expose the active owner's sign-out + identity
   through a context bridged to the shell level, mirroring the existing
   route-bridge pattern (`chat-surface-route-bridge.tsx`): the presenter (or
   dock host for the active pane) reports
   `{ user, userIdentity, handleSignOut }`; `ConsoleApp`'s `headerActions`
   renders a `GlobalIdentityChip` consuming it. Absent seam (pre-verification,
   no session) ⇒ the chip renders nothing (the session surface already owns
   the sign-in path).
2. **Chip contract (aria, verbatim reuse).** A single `<a href="/oauth2/sign_out">`
   in the banner with `aria-label={\`${user.initials} — sign out as ${userIdentity}\`}`
   — the EXACT existing contract, so `getByRole("link", { name: /sign out as/i })`
   keeps resolving. Principal text visible (`sre-user (sre-user@kubernaut.ai)`);
   WCAG 1.3.1/4.1.2 (announced text, not color/initials-only).
3. **Chat-local control REMOVED (single global control — owner decision point A).**
   Keeping both breaks the strict-mode e2e/RTL selectors (double match).
   The chat header avatar (`:2781-2789`) is deleted; unit cells that query it
   are updated in this PR to query the banner chip (same PR per the issue's
   "prefer a single global control if the suite can be updated in the same PR").
4. **Cleanup semantics unchanged (AC-12 core).** The chip invokes the SAME
   `handleSignOut` (sweep + tombstone + `notifyAuthLifecycleChanged` +
   `lifecycle.invalidate`), so cleanup fires from any surface. No new
   sign-out path is minted — the banner is a second handle onto one seam.
5. **Failure parity.** Storage-denied sweep in the chip: same contract —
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

- `UT-CONSOLE-403-001` (RED): the banner chip renders the principal and the
  aria-label contract on a NON-chat screen (investigations list). Defect
  caught: sign-out unreachable outside Chat.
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
