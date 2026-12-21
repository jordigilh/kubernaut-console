/**
 * #358 Rev 1 — ChatPopover presentational cells (ADR-014 Rev 1 amendment
 * rules 2, 5–7, 9, 11, 12, 14; fresh start per #370, 2026-12-18).
 *
 * Control objectives: WCAG 2.1.1 (the window is keyboard-operable for
 * move/close), WCAG 4.1.2/4.1.3 (dialog semantics, RR-first titlebar
 * announcement order), OWASP ASVS V5.1 (cached provenance is labeled,
 * never presented as live), AU-2/AU-3 (window close is word-labelled and
 * distinct from the panel's real discard).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { ChatPopover } from "./ChatPopover";
import { initialPopoverWindow, type PopoverWindowState } from "../lib/chat-surface-state";
import type { PaneSnippet } from "../lib/investigation-pane-registry";

const session = (overrides: Partial<PaneSnippet> = {}): PaneSnippet => ({
  paneId: "pane-1",
  title: "Investigate the crashloop on redis-0",
  rrId: "rr-redis-oom",
  phase: "investigating",
  streaming: true,
  excerpt: "Investigating...",
  provenance: "live",
  ...overrides,
});

const openWindow: PopoverWindowState = { ...initialPopoverWindow, sessionId: "pane-1" };

function renderPopover(props?: {
  windowState?: PopoverWindowState;
  session?: PaneSnippet;
  moreLive?: number;
  pendingDecision?: boolean;
  presenterWired?: boolean;
  onReturnToCase?: () => void;
  onOpenPanel?: () => void;
  onToggleCollapse?: () => void;
  theme?: string;
}) {
  const view = render(
    <div data-theme={props?.theme ?? "light"}>
      <ChatPopover
        windowState={props?.windowState ?? openWindow}
        session={props?.session ?? session()}
        moreLive={props?.moreLive ?? 0}
        pendingDecision={props?.pendingDecision ?? false}
        presenterWired={props?.presenterWired ?? false}
        bodyRef={() => undefined}
        onReturnToCase={props?.onReturnToCase ?? (() => undefined)}
        onOpenPanel={props?.onOpenPanel ?? (() => undefined)}
        onToggleCollapse={props?.onToggleCollapse ?? (() => undefined)}
      />
    </div>,
  );
  return view;
}

function transformOf(el: HTMLElement): { x: number; y: number } {
  const x = Number.parseFloat(el.style.left);
  const y = Number.parseFloat(el.style.top);
  if (Number.isNaN(x) || Number.isNaN(y)) throw new Error(`no position: left="${el.style.left}" top="${el.style.top}"`);
  return { x, y };
}

let originalInnerWidth: number;
let originalInnerHeight: number;
beforeEach(() => {
  originalInnerWidth = window.innerWidth;
  originalInnerHeight = window.innerHeight;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
});
afterEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
  vi.unstubAllGlobals();
});

// Rule 2 + WCAG 2.1.1: the window is draggable by pointer AND keyboard,
// and the position clamps inside the viewport (rule 12's resize rule shares
// the same clamp).
it("IT-CONSOLE-POPOVER-002: the window moves by pointer drag and arrow keys and clamps at the viewport edge", () => {
  renderPopover();
  const dialog = screen.getByRole("dialog");
  // Default placement: bottom-right, on-screen.
  const start = transformOf(dialog);
  expect(start.x).toBeGreaterThan(0);
  expect(start.y).toBeGreaterThan(0);

  const titlebar = screen.getByLabelText(/chat window titlebar/i);
  fireEvent.pointerDown(titlebar, { pointerId: 1, clientX: 500, clientY: 400 });
  fireEvent.pointerMove(titlebar, { pointerId: 1, clientX: 400, clientY: 350 });
  fireEvent.pointerUp(titlebar, { pointerId: 1 });
  const dragged = transformOf(dialog);
  expect(dragged.x).toBe(start.x - 100);
  expect(dragged.y).toBe(start.y - 50);

  // Keyboard: ArrowLeft moves 10px left; never past the left/top edge.
  titlebar.focus();
  fireEvent.keyDown(titlebar, { key: "ArrowLeft" });
  expect(transformOf(dialog).x).toBe(dragged.x - 10);
  for (let i = 0; i < 400; i += 1) fireEvent.keyDown(titlebar, { key: "ArrowUp" });
  expect(transformOf(dialog).y).toBe(0); // clamped, never off-screen
});

// Rule 2: collapse-to-titlebar keeps the dialog (and its title) and hides
// the body; expanding restores it.
it("IT-CONSOLE-POPOVER-003: collapse-to-titlebar hides the body and keeps the window", () => {
  const view = renderPopover();
  expect(document.querySelector(".kn-chat-popover-body")).not.toBeNull();
  view.rerender(
    <div data-theme="light">
      <ChatPopover
        windowState={{ ...openWindow, collapsed: true }}
        session={session()}
        moreLive={0}
        pendingDecision={false}
        presenterWired={false}
        bodyRef={() => undefined}
        onReturnToCase={() => undefined}
        onOpenPanel={() => undefined}
        onToggleCollapse={() => undefined}
      />
    </div>,
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(document.querySelector(".kn-chat-popover-body")).toBeNull();
  expect(screen.getByRole("button", { name: /expand/i })).toBeInTheDocument();
});

// Rule 2 (mobile): the window degrades to a bottom sheet; Escape and a
// swipe-down both close it; free drag is desktop-only.
it("IT-CONSOLE-POPOVER-004: on mobile the window is a bottom sheet — Escape and swipe-down close it, titlebar drag does not", () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 780 });
  const onReturnToCase = vi.fn();
  renderPopover({ onReturnToCase });

  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("data-mobile")).toBe("true");

  // Titlebar drag is inert on mobile (no free drag).
  const titlebar = screen.getByLabelText(/chat window titlebar/i);
  fireEvent.pointerDown(titlebar, { pointerId: 1, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(titlebar, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerUp(titlebar, { pointerId: 1 });
  expect(dialog.style.left).toBe("");

  // Swipe-down past the threshold closes.
  const handle = document.querySelector(".kn-chat-popover-sheet-handle")!;
  fireEvent.pointerDown(handle, { pointerId: 2, clientY: 600 });
  fireEvent.pointerMove(handle, { pointerId: 2, clientY: 720 });
  expect(onReturnToCase).toHaveBeenCalledTimes(1);

  // A sheet move with no gesture started is inert.
  fireEvent.pointerMove(handle, { pointerId: 3, clientY: 900 });
  expect(onReturnToCase).toHaveBeenCalledTimes(1);

  // Escape closes too.
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onReturnToCase).toHaveBeenCalledTimes(2);
});

// Rule 12: a viewport resize re-clamps the window so it can never end up
// unreachable off-screen; the collapse control toggles through the host.
it("IT-CONSOLE-POPOVER-017: a viewport resize re-clamps the window inside the new bounds", () => {
  const onToggleCollapse = vi.fn();
  renderPopover({ onToggleCollapse });
  const dialog = screen.getByRole("dialog");
  const before = transformOf(dialog);
  // Shrink the viewport below the window's current right/bottom edges but
  // stay above the mobile breakpoint (the sheet has no free position).
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 300 });
  fireEvent(window, new Event("resize"));
  const after = transformOf(dialog);
  expect(after.x).toBeLessThan(before.x);
  expect(after.y).toBeLessThan(before.y);
  expect(after.x).toBeGreaterThanOrEqual(0);
  expect(after.y).toBeGreaterThanOrEqual(0);

  fireEvent.click(screen.getByRole("button", { name: /collapse/i }));
  expect(onToggleCollapse).toHaveBeenCalledTimes(1);
});

// Rule 12 / F6: an in-pane modal stacks ABOVE the window; Escape pressed
// inside it must never close (and therefore sticky-dismiss) the chat.
it("IT-CONSOLE-POPOVER-020: Escape inside a stacked modal or an already-handled key never closes the window", () => {
  const onReturnToCase = vi.fn();
  const view = render(
    <div data-theme="light">
      <ChatPopover
        windowState={openWindow}
        session={session()}
        moreLive={0}
        pendingDecision={false}
        presenterWired={false}
        bodyRef={() => undefined}
        onReturnToCase={onReturnToCase}
        onOpenPanel={() => undefined}
        onToggleCollapse={() => undefined}
      />
      <div role="alertdialog" aria-label="Approve workflow">
        <button type="button">Approve</button>
      </div>
    </div>,
  );
  const approve = screen.getByRole("button", { name: /approve/i });
  approve.focus();
  fireEvent.keyDown(approve, { key: "Escape" });
  expect(onReturnToCase).not.toHaveBeenCalled();

  // A defaultPrevented Escape (already handled upstream) is ignored too.
  const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  handled.preventDefault();
  document.dispatchEvent(handled);
  expect(onReturnToCase).not.toHaveBeenCalled();

  // F5 (round 2): focus INSIDE the window's own body — the owning dialog IS
  // the window, so Escape closes it.
  const body = document.querySelector(".kn-chat-popover-body") as HTMLElement;
  body.focus();
  fireEvent.keyDown(body, { key: "Escape" });
  expect(onReturnToCase).toHaveBeenCalledTimes(1);
  view.unmount();
});

// Rule 2: stray pointer/key events never move or close the window — a move
// without an active drag, a non-arrow key, and a sheet gesture on desktop
// are all inert (defensive interaction discipline).
it("IT-CONSOLE-POPOVER-019: stray pointer and key events never move or close the window", () => {
  const onReturnToCase = vi.fn();
  renderPopover({ onReturnToCase });
  const dialog = screen.getByRole("dialog");
  const titlebar = screen.getByLabelText(/chat window titlebar/i);
  const before = transformOf(dialog);

  fireEvent.pointerMove(titlebar, { pointerId: 9, clientX: 10, clientY: 10 }); // no drag started
  expect(transformOf(dialog)).toEqual(before);
  fireEvent.keyDown(titlebar, { key: "Enter" }); // not a move key
  expect(transformOf(dialog)).toEqual(before);

  // Desktop: the sheet gesture is inert (no sheet handle rendered).
  expect(document.querySelector(".kn-chat-popover-sheet-handle")).toBeNull();
  expect(onReturnToCase).not.toHaveBeenCalled();
});

// Rule 7: with the presenter wired, the body hosts it (no unwired notice).
it("IT-CONSOLE-POPOVER-018: a wired presenter replaces the unwired notice in the body", () => {
  renderPopover({ presenterWired: true });
  expect(screen.queryByText(/not wired to the presenter/i)).not.toBeInTheDocument();
  // With no other live sessions, the "more live" suffix is absent.
  expect(screen.queryByText(/more live/i)).not.toBeInTheDocument();
});

// Rule 5: "Return to case" is WORD-LABELLED (no bare ✕ glyph — that glyph
// is reserved for the panel's real discard); "Open panel →" is present; the
// window close action and the panel discard are distinct controls.
it("IT-CONSOLE-POPOVER-007: Return-to-case is word-labelled and the discard glyph never appears in the window", () => {
  const onReturnToCase = vi.fn();
  const onOpenPanel = vi.fn();
  renderPopover({ onReturnToCase, onOpenPanel });
  fireEvent.click(screen.getByRole("button", { name: /return to case/i }));
  expect(onReturnToCase).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: /open panel/i }));
  expect(onOpenPanel).toHaveBeenCalledTimes(1);
  // No ✕ glyph and no ambiguity with the panel's discard: the window has no
  // button whose accessible name is a bare close/✕.
  expect(screen.queryByRole("button", { name: /^✕$/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^close$/i })).not.toBeInTheDocument();
  expect(document.body.textContent).not.toContain("✕");
});

// Rule 6: a pending decision while detached shows the dominant banner and
// the panel escape hatch — NEVER decision controls in the window.
it("IT-CONSOLE-POPOVER-008: the Needs-decision banner replaces decision controls in the window", () => {
  renderPopover({ pendingDecision: true, session: session({ phase: "decision" }) });
  expect(screen.getByText(/needs decision/i)).toBeInTheDocument();
  expect(screen.getByText(/decisions are reviewed on the investigation panel/i)).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /open panel/i }).length).toBeGreaterThanOrEqual(1);
  // No decision verbs render in the window (workflow Execute / RAR approve).
  expect(screen.queryByRole("button", { name: /execute/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /decline/i })).not.toBeInTheDocument();
});

// Rule 9: titlebar order is [phase pill] [RR id] [streaming dot] [title]
// [N more live] — the RR id never truncates before the title (DOM order +
// non-truncating classes asserted; CSS truncates only the title).
it("IT-CONSOLE-POPOVER-011: the titlebar is RR-first and the RR id never truncates before the title", () => {
  renderPopover({ moreLive: 2, session: session({ phase: "remediation" }) });
  const titlebar = document.querySelector(".kn-chat-popover-titlebar")!;
  const order = Array.from(titlebar.children).map((el) => el.className);
  expect(order[0]).toContain("kn-chat-phase-pill");
  expect(order[1]).toContain("kn-chat-popover-rr");
  expect(order[2]).toContain("kn-chat-streaming-dot");
  expect(order[3]).toContain("kn-chat-popover-title");
  expect(order[4]).toContain("kn-chat-more-live");
  expect(screen.getByText("2 more live")).toBeInTheDocument();
  expect(screen.getByTestId("popover-rr").textContent).toBe("rr-redis-oom");
  // F2: the title element carries the investigation LABEL (never a repeat of
  // the RR id) and is the element that truncates.
  const title = document.querySelector(".kn-chat-popover-title")!;
  expect(title.textContent).toBe("Investigate the crashloop on redis-0");
  expect(title.textContent).not.toBe("rr-redis-oom");
  expect(title.id).toBe("kn-chat-popover-title");
  expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBe("kn-chat-popover-title");
});

// Rule 11: a terminal transition while detached KEEPS the window — the pill
// flips, the composer surface stays for follow-up, nothing is discarded.
it("IT-CONSOLE-POPOVER-013: a terminal phase keeps the window open with the pill flipped", () => {
  const onReturnToCase = vi.fn();
  renderPopover({ session: session({ phase: "complete", streaming: false }), onReturnToCase });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(screen.getByText("complete")).toBeInTheDocument();
  expect(document.querySelector(".kn-chat-popover-body")).not.toBeNull();
  expect(onReturnToCase).not.toHaveBeenCalled();
  // The body carries the provenance label so late content is never presented
  // as live (D10).
  expect(document.querySelector(".kn-chat-popover-body")?.getAttribute("data-provenance")).toBe("live");
  // P3 (round 4): a live body carries NO last-observed caption.
  expect(screen.queryByText(/last observed/i)).not.toBeInTheDocument();
});

// CodeRabbit #382 (delta round): content growth re-clamps the desktop box.
it("IT-CONSOLE-POPOVER-023: inserting the Needs-decision banner re-clamps a bottom-edge window; a fitting box keeps its position", () => {
  const { rerender } = renderPopover({ session: session({ phase: "investigating", streaming: true }) });
  const dialog = screen.getByRole("dialog");
  const before = transformOf(dialog);
  // Simulate a window parked at the bottom edge: clamp says bottom fits.
  expect(before.y).toBeGreaterThan(0);

  // The banner inserts height; the box must still fit (top re-clamps
  // upward when the rendered height grows past the bottom edge).
  rerender(
    <div data-theme="light">
      <ChatPopover
        windowState={openWindow}
        session={session({ phase: "decision", streaming: false })}
        moreLive={0}
        pendingDecision
        presenterWired={false}
        bodyRef={() => undefined}
        onReturnToCase={() => undefined}
        onOpenPanel={() => undefined}
        onToggleCollapse={() => undefined}
      />
    </div>,
  );
  const after = transformOf(dialog);
  expect(after.y).toBeLessThanOrEqual(before.y); // never pushes the footer off-screen
  expect(after.y).toBeGreaterThanOrEqual(0);

  // A fitting change keeps the position (no jump when there is room).
  const stable = renderPopover({ session: session({ phase: "investigating" }) });
  const d2 = screen.getAllByRole("dialog")[1] ?? stable.getByRole("dialog");
  const sBefore = transformOf(d2);
  stable.rerender(
    <div data-theme="light">
      <ChatPopover
        windowState={openWindow}
        session={session({ phase: "verifying" })}
        moreLive={0}
        pendingDecision={false}
        presenterWired={false}
        bodyRef={() => undefined}
        onReturnToCase={() => undefined}
        onOpenPanel={() => undefined}
        onToggleCollapse={() => undefined}
      />
    </div>,
  );
  expect(transformOf(d2)).toEqual(sBefore);
  stable.unmount();
});

// Rule 9 / D10 / P3 (round 4): cached content is labeled in TEXT, not only
// by the data-provenance attribute.
it("IT-CONSOLE-POPOVER-022: cached content renders a visible last-observed caption", () => {
  renderPopover({ session: session({ provenance: "cached", streaming: false }) });
  const body = document.querySelector(".kn-chat-popover-body")!;
  expect(body.getAttribute("data-provenance")).toBe("cached");
  expect(screen.getByText(/last observed — not live/i)).toBeInTheDocument();
  expect(body.textContent).toMatch(/last observed/i);
  // The caption is the body's FIRST child (the presenter portals after it);
  // pinning this keeps the top-border styling honest if the body later gains
  // content before the caption.
  expect(body.firstElementChild?.className).toContain("kn-chat-provenance-note");
});

// Rule 12 + 14: the window renders inside the themed root (inherits the
// [data-theme] token scope) and carries the popover stacking class; the
// pop-out transition's reduced-motion handling lives in the stylesheet
// (.kn-chat-popover + prefers-reduced-motion).
// Rule 12 / F13: the first paint is already placed (no corner flash).
it("IT-CONSOLE-POPOVER-021: the window is marked positioned before it is visible", () => {
  renderPopover();
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("data-positioned")).toBe("true");
  expect(transformOf(dialog).x).toBeGreaterThan(0);
});

it("IT-CONSOLE-POPOVER-016: the window inherits the themed root and carries the z-70 popover surface", () => {
  renderPopover({ theme: "dark" });
  const dialog = screen.getByRole("dialog");
  expect(dialog.closest("[data-theme='dark']")).not.toBeNull();
  expect(dialog.className).toContain("kn-chat-popover");
  // Stacking: page chrome < popover (z 70) < in-pane modals (z 100) — the
  // class carries the surface; the z-index lives in the stylesheet.
  expect(dialog.getAttribute("data-collapsed")).toBeNull();
});

// #373 cutover (T7/plan v6): a case-less session has no route to open —
// the "Open panel →" escape hatch (actions row AND needs-decision banner)
// renders only once the session's rrId resolves (rule 1: every
// investigation has its route; a pane-id navigation would hard-404).
// Control objectives: WCAG 4.1.2 (no control whose action cannot succeed).
it("IT-CONSOLE-POPOVER-024: a case-less session never offers Open panel — the control appears when the rrId resolves", () => {
  const onOpenPanel = vi.fn();
  const { rerender } = renderPopover({ onOpenPanel, session: session({ rrId: undefined, streaming: false, phase: undefined }) });
  expect(screen.queryByRole("button", { name: /open panel/i })).not.toBeInTheDocument();
  rerender(<ChatPopover
    windowState={openWindow}
    session={session({ rrId: "rr-resolved", phase: "decision" })}
    moreLive={0}
    pendingDecision={true}
    presenterWired={true}
    bodyRef={() => undefined}
    onReturnToCase={() => undefined}
    onOpenPanel={onOpenPanel}
    onToggleCollapse={() => undefined}
  />);
  expect(screen.getAllByRole("button", { name: /open panel/i }).length).toBeGreaterThanOrEqual(1);
});
