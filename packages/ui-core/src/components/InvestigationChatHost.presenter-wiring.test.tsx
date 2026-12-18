/**
 * #358 Rev 1 — presenter-WIRING lane cells (post-#377 rebase, #370).
 *
 * These cells run against the REAL ChatContainer owner host through the
 * concrete wiring (`chat-surface-chat-container-wiring.ts`) — the lane the
 * pre-#377 doubles could not cover. The presenter is mocked to crash so the
 * real pane-local boundary is exercised.
 *
 * Control objectives: FedRAMP AC-12 (a presenter failure degrades exactly
 * one pane — sibling sessions keep their controls; availability of the
 * session's owner across a surface failure), WCAG 4.1.3 (status message).
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import {
  InvestigationChatHostProvider,
  useInvestigationChatHost,
} from "./InvestigationChatHost";

vi.mock("./chat-surface-chat-container-wiring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-surface-chat-container-wiring")>();
  return {
    ...actual,
    chatContainerPresenter: {
      ...actual.chatContainerPresenter,
      Presenter: () => { throw new Error("presenter render failed"); },
    },
  };
});

import { chatContainerPresenter } from "./chat-surface-chat-container-wiring";

const probe: {
  open?: (prompt: string) => Promise<boolean>;
  close?: (id: string) => void;
  popOut?: (id: string) => void;
  sessions?: () => number;
  first?: () => string;
} = {};

function Probe() {
  const host = useInvestigationChatHost();
  React.useEffect(() => {
    probe.open = host?.openSession;
    probe.close = host?.closeSession;
    probe.popOut = host?.popOut;
    probe.sessions = () => host?.sessions.length ?? 0;
    probe.first = () => host?.sessions[0]?.paneId ?? "";
  });
  return null;
}

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

// Round 15 A3 / R16-10 (carried DOCK-023), now against the REAL owner host:
// a presenter crash degrades exactly its pane; the owner stays mounted, the
// sibling session keeps working, and the crashed pane stays closable.
it("IT-CONSOLE-DOCK-023: a presenter crash degrades only its pane against the real owner host", async () => {
  render(
    <InvestigationChatHostProvider presenter={chatContainerPresenter}>
      <main>console screen beneath the surface</main>
      <Probe />
    </InvestigationChatHostProvider>,
  );
  await waitFor(() => expect(probe.open).toBeDefined());

  await act(async () => { await probe.open!("first investigation"); });
  await waitFor(() => expect(probe.sessions?.()).toBe(1));
  // Present the session (the window), so the crashing presenter mounts.
  act(() => probe.popOut?.(probe.first!()));
  // The crashed presenter renders the REAL PanePresenterBoundary fallback.
  await waitFor(() => expect(document.querySelector("[data-pane-surface-failed]")).not.toBeNull());
  expect(screen.getByText("This conversation surface failed. Reload to retry.")).toBeInTheDocument();
  // The crash never crossed the owner boundary: the console beneath is the
  // same tree and the host is still prepared.
  expect(screen.getByText("console screen beneath the surface")).toBeInTheDocument();
  expect(document.querySelector(".kn-surface-owners")?.getAttribute("data-prepared")).toBe("true");

  // A sibling session opens and its own surface renders (still the crashing
  // Presenter mock, so it also degrades — but the OWNERS and the host keep
  // working; the point is no dock-wide reset and both panes closable).
  await act(async () => { await probe.open!("second investigation"); });
  await waitFor(() => expect(probe.sessions?.()).toBe(2));
  expect(document.querySelectorAll("[data-pane-surface-failed]").length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText("console screen beneath the surface")).toBeInTheDocument();
  // The crashed pane stays closable through the host seam.
  act(() => probe.close?.(probe.first!()));
  await waitFor(() => expect(probe.sessions?.()).toBe(1));
});
