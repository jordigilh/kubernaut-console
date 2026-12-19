import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsoleApp } from "./ConsoleApp";
import { ChatSurface, ChatSurfaceContext, InvestigationChatHostProvider } from "@kubernaut/ui-core";
import type { ChatSurfaceValue, QualifiedConversationBinding, WorkspaceConversationHost } from "@kubernaut/ui-core";
import { chatContainerPresenter } from "@kubernaut/ui-core";

// #238 (residual, §#238 rev 3 — CodeRabbit review fix, PR #308
// r4891151749): direct pins (UT-CONSOLE-238-152, next free ledger ID —
// -150/-151 name the ErrB2 region-crash tests on main) for ConsoleApp's
// #249 layer-2 gate on the `workspaceConversation` seam. The host
// (App.tsx, rev 3) supplies the
// binding unconditionally from the live chat owner — exactly like every
// other host-injected live read — so the auth-lifecycle withdrawal is
// ConsoleApp's own: an AUTH-caused approvals fence must withdraw the
// binding (workspace fails closed to the honest note) even though the
// host still supplies it, while an approvals-less thin host (no session
// contract) keeps the supplied binding. These were previously covered
// only indirectly (the conversation tests passed no approvals prop at
// all, so `authVerified` defaulted true).
//
// Control objectives: FedRAMP AC-12 / SOC 2 CC6.3 (session fencing),
// AC-6/CC6.1 (no conversation presentation for an unverified session),
// OWASP ASVS V4 (fail-closed access control, zero presenters).

function SurfacePresenterStub() {
  return <div data-testid="surface-presenter">Live conversation</div>;
}

const verifiedWorkspaceRead = () => Promise.resolve({
  status: "ready" as const,
  outcome: "verified" as const,
  method: "owner-reference-gvk-name-uid",
  provenance: { source: "remediation-request", observedAt: "2026-12-11T12:00:00Z" },
  workspace: { sessionName: "is-rr-1", phase: "Active", createdAt: "2026-12-11T12:00:00Z" },
});

const investigationsWithWorkspace = {
  readList: async () => ({ status: "unavailable" as const, message: "not read in this test" }),
  readCase: async () => ({ status: "unavailable" as const, message: "not read in this test" }),
  readWorkspace: verifiedWorkspaceRead,
};

const qualifiedBinding = (rrId: string): QualifiedConversationBinding => ({
  rrId,
  scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1" },
});

// #373 cutover: Presenter/conversation are RETIRED from ChatSurfaceValue
// (rule 7) — the surface carries only the D9 phase contract; the panel
// seat / popover own the presenter.
const readySurface: ChatSurfaceValue = { phase: "ready", Surface: ChatSurface };
void SurfacePresenterStub;

const conversation: WorkspaceConversationHost = { resolveBinding: (_rrId) => qualifiedBinding("rr-1") };

const authFencedApprovals = {
  approvals: {
    // #249 layer-2 semantics: the auth cause makes the session unverified.
    snapshot: {
      phase: "fenced" as const,
      causes: new Set(["auth" as const]),
      message: "The approvals session must be re-verified.",
    } as never,
    retry: () => {},
    retryFence: () => {},
  },
};

const incarnationFencedApprovals = {
  approvals: {
    // #249 documented policy: an incarnation-only fence leaves the auth
    // session verified — reads continue (and the binding stays supplied).
    snapshot: {
      phase: "fenced" as const,
      causes: new Set(["incarnation" as const]),
      message: "The backend incarnation could not be verified for the approvals session.",
    } as never,
    retry: () => {},
    retryFence: () => {},
  },
};

function renderWorkspace(props: Partial<Parameters<typeof ConsoleApp>[0]> = {}) {
  window.history.replaceState(null, "", "/investigations/workspace/rr-1");
  const node = (
    <ConsoleApp
      investigationsRead={investigationsWithWorkspace}
      workspaceConversation={conversation}
      {...props}
    />
  );
  // #358 (ADR-014 Rev 1): the gate governs the OPEN-IN-PANEL affordance —
  // the real chat-surface host (page-memory, no scope) supplies the seam.
  return render(
    <ChatSurfaceContext.Provider value={readySurface}>
      <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId="rr-1">{node}</InvestigationChatHostProvider>
    </ChatSurfaceContext.Provider>,
  );
}

describe("UT-CONSOLE-238-152: ConsoleApp layer-2 withdrawal of the workspaceConversation binding (#249 gate)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("keeps the open-in-panel affordance live for a supplied binding with no approvals session contract (thin host)", async () => {
    renderWorkspace();
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // ADR-014 §5: the qualified binding opens a FRESH dock pane — the
    // workspace region never mounts a presenter.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    });
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
  });

  it("withdraws the binding under an AUTH-caused approvals fence — the workspace region fails closed to the honest note", async () => {
    renderWorkspace(authFencedApprovals);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // The binding is withdrawn by ConsoleApp's layer 2 even though the host
    // still supplies it: the workspace region renders the honest not-live
    // note, mounts NO presenter, and offers no open-in-panel affordance
    // (ADR-014 §5: the pane is a FRESH conversation — a withdrawn binding
    // opens nothing). The withdrawal is about the workspace binding, not
    // the dock surface itself.
    await waitFor(() => {
      expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    });
    expect(screen.queryByRole("button", { name: /open investigation in panel/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
  });

  it("keeps the open-in-panel affordance supplied under an INCARNATION-only fence (reads continue)", async () => {
    renderWorkspace(incarnationFencedApprovals);
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /open investigation in panel/i })).toBeVisible();
    });
  });
});
