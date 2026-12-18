/* Investigation dock study (#358). Static design reference; not runtime code.
 *
 * Gmail-style RIGHT RAIL (owner direction, 2026-12-17 — the #358 Vision):
 * - one ACTIVE chat column docked to the right edge; opening a new
 *   investigation minimizes the current one into a bubble at the bottom
 *   of the rail (state stays "live": a late event updates the minimized
 *   entry's snippet WITHOUT touching the active pane);
 * - snippet candidates per maintainer direction: phase pill, RR id, last
 *   agent-message excerpt, streaming indicator — with D10 honesty (cached
 *   content is labeled "last observed", never presented as live);
 * - right rail + horizontal resize with width cap (the rail never swallows
 *   the page); narrow-screen collapse (CSS only, viewport < 700px);
 * - keyboard navigation between dock entries (roving tabindex, Arrow keys);
 * - ARIA discipline: only the active pane keeps role="log" aria-live;
 *   minimized entries are listitems announcing a summary.
 */
(function () {
  "use strict";

  const PANE_MIN_PX = 320;
  const PANE_MAX_PX = 560; // width cap: the rail never swallows the page

  const dock = document.getElementById("dock");
  const strip = document.getElementById("dock-strip");
  const stripLabel = document.getElementById("dock-strip-label");
  const paneTitle = document.getElementById("active-pane-title");
  const panePhase = document.getElementById("active-phase");
  const paneLog = document.getElementById("pane-log");
  const paneFootnote = document.getElementById("pane-footnote");
  const minimizeBtn = document.getElementById("pane-minimize");
  const closeBtn = document.getElementById("pane-close");
  const confirmBtn = document.getElementById("pane-confirm");
  const inputRow = document.getElementById("pane-input-row");
  const input = document.getElementById("pane-input");

  /** Synthetic pane state. A real implementation derives every field from the
   * pane's own owner (useChatOwner) — never another pane's. */
  const panes = new Map(); // paneId -> { id, caseId, rrId, phase, streaming, excerpt, minimized }
  let activeId = null;
  let seq = 0;

  const PHASE_LABEL = {
    investigating: "Investigating",
    "awaiting-approval": "Awaiting approval",
    executing: "Executing",
    complete: "Complete",
  };

  function excerptOf(pane) {
    if (pane.streaming) return "Streaming response…";
    return pane.excerpt ? pane.excerpt : "No agent messages yet";
  }

  function renderPaneHeader(pane) {
    paneTitle.textContent = pane ? pane.caseId + " · " + pane.rrId : "No active investigation";
    if (pane && pane.phase) {
      panePhase.hidden = false;
      panePhase.dataset.phase = pane.streaming ? "streaming" : pane.phase;
      panePhase.textContent = pane.streaming ? "Streaming" : PHASE_LABEL[pane.phase] || pane.phase;
    } else {
      panePhase.hidden = true;
    }
    paneLog.innerHTML = "";
    if (pane) {
      const msg = document.createElement("div");
      msg.className = "dock-msg";
      msg.dataset.role = "agent";
      // Round 15 M21 (review 6374708954): provenance tracks whether the
      // content is CACHED, independently of the minimized/active state —
      // reactivating a pane must not relabel retained content as live.
      msg.dataset.provenance = pane.cached ? "cached" : "live";
      msg.textContent = excerptOf(pane);
      paneLog.appendChild(msg);
      paneFootnote.textContent = pane.cached
        ? "Restored from minimized: cached content above is labeled last observed, not a live replay."
        : "Single active panel: opening another investigation minimizes this one; its status subscription and gates stay live.";
    } else {
      paneFootnote.textContent = "Open an investigation from the case list.";
    }
  }

  function renderStrip() {
    for (const el of Array.from(strip.querySelectorAll(".dock-entry"))) el.remove();
    const entries = Array.from(panes.values());
    stripLabel.hidden = entries.length === 0;
    for (const pane of entries) {
      const li = document.createElement("div");
      li.className = "dock-entry";
      li.setAttribute("role", "listitem");
      if (pane.id === activeId) li.setAttribute("aria-current", "true");
      // Minimized headers announce a SUMMARY, never the transcript; late
      // updates arrive politely and are labeled cached.
      li.id = "dock-entry-" + pane.id;

      const main = document.createElement("div");
      main.className = "dock-entry-main";

      const title = document.createElement("div");
      title.className = "dock-entry-title";
      const pill = document.createElement("span");
      pill.className = "phase-pill";
      pill.dataset.phase = pane.streaming ? "streaming" : pane.phase;
      pill.textContent = pane.streaming ? "Streaming" : PHASE_LABEL[pane.phase] || pane.phase;
      title.append(pane.rrId, pill);
      main.appendChild(title);

      const snippet = document.createElement("div");
      snippet.className = "dock-entry-snippet";
      // Round 15 M21 + Round 16 R16-7: live provenance requires BOTH fresh
      // content AND the active pane — a minimized entry stays
      // cached/"last observed" even after a late update delivers new text.
      snippet.dataset.provenance = !pane.cached && pane.id === activeId ? "live" : "cached";
      snippet.textContent = excerptOf(pane);
      main.appendChild(snippet);
      li.appendChild(main);

      const focus = document.createElement("button");
      focus.type = "button";
      focus.textContent = pane.id === activeId ? "Active" : "Open";
      focus.setAttribute("aria-label", "Open investigation " + pane.rrId + " in the active pane");
      // Roving tabindex: one tab stop for the whole stack.
      focus.tabIndex = pane.id === rovingId ? 0 : -1;
      focus.addEventListener("click", () => { rovingId = pane.id; activate(pane.id); });
      focus.addEventListener("keydown", rovingKeydown);
      li.appendChild(focus);

      const close = document.createElement("button");
      close.type = "button";
      close.className = "dock-entry-close";
      close.textContent = "✕";
      close.setAttribute("aria-label", "Close docked investigation " + pane.rrId + " (state discarded)");
      close.addEventListener("click", () => closePane(pane.id));
      li.appendChild(close);

      strip.appendChild(li);
    }
  }

  function render() {
    renderPaneHeader(activeId ? panes.get(activeId) : null);
    renderStrip();
    // Phone contract (ADR-014 §4): the ≤699px rules collapse the sheet
    // backdrop when no pane is active — the strip + FAB stay as the entry
    // surface. Desktop styling ignores the attribute.
    dock.dataset.paneActive = activeId ? "true" : "false";
    if (typeof renderFab === "function") renderFab();
  }

  function openPane(data) {
    seq += 1;
    const pane = {
      id: "pane-" + seq,
      caseId: data.case,
      rrId: data.rr,
      phase: "investigating",
      streaming: false,
      excerpt: data.excerpt,
      // Round 15 M21: cached-content flag, cleared only when NEW content is
      // observed — independent of minimized/active state.
      cached: false,
    };
    // Opening a new pane minimizes the active one; nothing tears down.
    if (activeId) { panes.get(activeId).minimized = true; panes.get(activeId).cached = true; }
    panes.set(pane.id, pane);
    activeId = pane.id;
    rovingId = pane.id;
    render();
    input.focus();
  }

  function activate(id) {
    if (!panes.has(id)) return;
    if (activeId && activeId !== id) { panes.get(activeId).minimized = true; panes.get(activeId).cached = true; }
    const pane = panes.get(id);
    // Round 15 M21: reactivation clears ONLY the minimized flag — retained
    // content stays labeled cached until a NEW observation arrives.
    pane.minimized = false;
    activeId = id;
    render();
    input.focus();
  }

  function closePane(id) {
    panes.delete(id);
    if (activeId === id) {
      activeId = panes.size ? panes.keys().next().value : null;
      // Round 15 M21: the successor's retained content keeps its cached
      // label — closePane must not relabel it live either.
      if (activeId) panes.get(activeId).minimized = false;
    }
    // Round 15 M20 (review 6374708954): keep a roving target when no pane
    // is active — with all panes minimized (activeId null) the closed pane's
    // roving slot must move to a REMAINING entry, and with no panes left
    // focus lands on the FAB (the only entry point); otherwise every strip
    // button gets tabIndex=-1 and keyboard users cannot restore anything.
    if (rovingId === id) {
      rovingId = activeId || (panes.size ? panes.keys().next().value : null);
    }
    render();
    if (rovingId) {
      const nextButton = strip.querySelector("#dock-entry-" + rovingId + " button:first-of-type");
      if (nextButton && document.activeElement === document.body) nextButton.focus();
    } else if (panes.size === 0 && document.activeElement === document.body) {
      fab.focus();
    }
  }

  // --- Roving tabindex keyboard navigation between dock entries ---
  // The bubble stack is vertical: ArrowUp/ArrowDown move between entries.
  let rovingId = null;
  function entryButtons() {
    return Array.from(strip.querySelectorAll(".dock-entry button:first-of-type"));
  }
  function rovingKeydown(event) {
    const buttons = entryButtons();
    const idx = buttons.indexOf(event.currentTarget);
    if (idx < 0) return;
    let next = -1;
    if (event.key === "ArrowDown") next = Math.min(idx + 1, buttons.length - 1);
    else if (event.key === "ArrowUp") next = Math.max(idx - 1, 0);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    if (next < 0) return;
    event.preventDefault();
    buttons[idx].tabIndex = -1;
    buttons[next].tabIndex = 0;
    buttons[next].focus();
    rovingId = buttons[next].parentElement.id.replace("dock-entry-", "");
  }

  // --- Case list: open a pane ---
  for (const button of document.querySelectorAll(".open-in-dock")) {
    button.addEventListener("click", () => {
      if (capReached()) {
        // Mirrored into the pane footnote so the refusal is visible while
        // the FAB composer popover is closed (review: the notice alone is
        // invisible there).
        capNotice.hidden = false;
        capNotice.textContent = capRefusalText();
        paneFootnote.textContent = capRefusalText();
        return;
      }
      openPane({
        case: button.dataset.case,
        rr: button.dataset.rr,
        excerpt: button.dataset.excerpt,
      });
    });
  }

  minimizeBtn.addEventListener("click", () => {
    if (!activeId) return;
    const pane = panes.get(activeId);
    pane.minimized = true;
    pane.cached = true;
    const minimizedId = activeId;
    activeId = null;
    render();
    // Focus moves into the stack — onto the entry of the pane just
    // minimized, not merely the first entry (Map order ≠ minimized order).
    const entry = strip.querySelector("#dock-entry-" + minimizedId + " button:first-of-type");
    if (entry) entry.focus();
    else { const buttons = entryButtons(); if (buttons.length) buttons[0].focus(); }
  });

  closeBtn.addEventListener("click", () => { if (activeId) closePane(activeId); });

  inputRow.addEventListener("submit", (event) => {
    event.preventDefault();
    // Inert by design: the study never fabricates an agent reply.
    input.value = "";
  });

  // --- Horizontal resize with cap ---
  const resize = document.getElementById("dock-resize");
  function setPaneWidth(px) {
    const clamped = Math.min(PANE_MAX_PX, Math.max(PANE_MIN_PX, px));
    // The variable lives on <body> (the common ancestor) so every reader —
    // the rail and anything that measures it — sees the live value.
    document.body.style.setProperty("--dock-pane-width", clamped + "px");
    resize.setAttribute("aria-valuenow", String(clamped));
    resize.setAttribute("aria-valuetext", clamped + " pixels wide");
  }
  resize.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") { event.preventDefault(); setPaneWidth(currentPx() + 32); }
    if (event.key === "ArrowRight") { event.preventDefault(); setPaneWidth(currentPx() - 32); }
    if (event.key === "Home") { event.preventDefault(); setPaneWidth(PANE_MIN_PX); }
    if (event.key === "End") { event.preventDefault(); setPaneWidth(PANE_MAX_PX); }
  });
  function currentPx() {
    return Number(resize.getAttribute("aria-valuenow")) || 400;
  }
  let dragging = false;
  resize.addEventListener("pointerdown", (event) => {
    dragging = true;
    dock.dataset.resizing = "true";
    resize.setPointerCapture(event.pointerId);
  });
  resize.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    setPaneWidth(window.innerWidth - event.clientX);
  });
  resize.addEventListener("pointerup", () => { dragging = false; dock.dataset.resizing = "false"; });
  // --- Entry FAB + popover composer + concurrency cap state ---
  const SESSION_CAP = 3; // synthetic stand-in for the AF per-user session cap
  const fab = document.getElementById("dock-fab");
  const fabHost = document.getElementById("dock-fab-host");
  const popover = document.getElementById("fab-popover");
  const capNotice = document.getElementById("fab-cap-notice");
  const fabStart = document.getElementById("fab-start");
  const composer = document.getElementById("fab-composer");

  let capBlocked = false;
  let popoverOpen = false;

  function capReached() {
    // Presentation-only projection of the backend's per-user session cap.
    return capBlocked || panes.size >= SESSION_CAP;
  }

  // One refusal string, shared by the FAB composer notice and the case-list
  // guard — kept in a single place so the two surfaces cannot drift.
  function capRefusalText() {
    return "Session limit reached: at most " + SESSION_CAP
      + " active investigations per user. Close an investigation first — nothing was started.";
  }

  function renderFab() {
    const blocked = capReached();
    fab.disabled = blocked;
    fab.setAttribute("aria-label", blocked
      ? "New investigation unavailable — per-user session cap reached; close an investigation first"
      : "New investigation");
    fab.title = blocked
      ? "Session limit reached (3 active investigations). Close an investigation to start a new one."
      : "";
    if (popoverOpen) {
      capNotice.hidden = !blocked;
      if (blocked) {
        capNotice.textContent = capRefusalText();
        fabStart.disabled = true;
      } else {
        fabStart.disabled = false;
      }
    }
  }

  fab.addEventListener("click", () => {
    if (fab.disabled) return;
    popoverOpen = !popoverOpen;
    popover.hidden = !popoverOpen;
    fab.setAttribute("aria-expanded", String(popoverOpen));
    if (popoverOpen) { renderFab(); composer.focus(); }
  });
  document.getElementById("fab-cancel").addEventListener("click", () => {
    popoverOpen = false;
    popover.hidden = true;
    fab.setAttribute("aria-expanded", "false");
    fab.focus();
  });
  document.getElementById("pane-width").addEventListener("change", (event) => {
    setPaneWidth(Number(event.target.value));
  });
  document.getElementById("cap-state").addEventListener("change", (event) => {
    capBlocked = event.target.value === "blocked";
    renderFab();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && popoverOpen) {
      popoverOpen = false;
      popover.hidden = true;
      fab.setAttribute("aria-expanded", "false");
      fab.focus();
    }
  });

  // --- Late event for a minimized pane: snippet-only update, pane isolation ---
  document.getElementById("late-event-fire").addEventListener("click", () => {
    const target = document.getElementById("late-event-target").value;
    // Repeated RR ids: prefer the pane that is NOT active, so a late event
    // for a minimized twin is not swallowed by the active-pane rejection;
    // an exact pane-id hit keeps the rejection path for the active pane's
    // own id (review).
    const all = Array.from(panes.values());
    const pane = all.find((p) => p.id === target)
      || all.find((p) => p.rrId === target && p.id !== activeId)
      || all.find((p) => p.rrId === target);
    if (!pane) {
      paneFootnote.textContent = "Late event target has no docked pane — open it from the case list first.";
      return;
    }
    if (pane.id === activeId) {
      // Rejection feedback goes to the footnote — NEVER the phase pill,
      // which keeps announcing the pane's stored phase (review).
      paneFootnote.textContent = "Late event ignored for the ACTIVE pane in this study — it targets a minimized pane (pane isolation cell).";
      return;
    }
    // Only the minimized entry's snippet changes; the active pane's DOM and
    // state are untouched (the registry updates one pane's projection).
    // Round 15 M21: a NEW observation clears the cached-content label.
    pane.phase = "awaiting-approval";
    pane.streaming = false;
    pane.cached = false;
    pane.excerpt = "Workflow 'restart-rollout' selected; waiting for operator approval.";
    const snippet = document.querySelector("#dock-entry-" + pane.id + " .dock-entry-snippet");
    // Round 16 R16-7 (CodeRabbit re-review): the MINIMIZED snippet keeps its
    // last-rendered cached/"last observed" label even as the excerpt updates
    // — late updates arrive politely and stay labeled cached (screen
    // contracts); the new observation clears pane.cached for the pane
    // message view on reactivation, not for the minimized snippet.
    if (snippet) snippet.textContent = excerptOf(pane);
    const pill = document.querySelector("#dock-entry-" + pane.id + " .phase-pill");
    if (pill) {
      pill.dataset.phase = pane.phase;
      pill.textContent = PHASE_LABEL[pane.phase];
    }
  });

  // --- In-pane modal stacking (clear-history confirmation analog) ---
  const modalToggle = document.getElementById("modal-toggle");
  let modal = null;
  let modalInvoker = null;
  // Round 15 M22 (review 6374708954): the dialog promised to trap focus —
  // now it does: Tab/Shift+Tab cycle within it, and hideModal() restores
  // focus to the invoking control (WCAG 2.4.3).
  function hideModal() {
    if (!modal) return;
    modal.remove();
    modal = null;
    if (modalInvoker && document.activeElement === document.body) modalInvoker.focus();
    modalInvoker = null;
  }
  confirmBtn.addEventListener("click", () => { if (activeId) showModal(); });
  modalToggle.addEventListener("click", showModal);
  function showModal() {
    hideModal();
    modalInvoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modal = document.createElement("div");
    modal.className = "dock-modal-backdrop";
    modal.innerHTML =
      '<div class="dock-modal" role="dialog" aria-modal="true" aria-labelledby="dock-modal-title">' +
      "<h3 id=\"dock-modal-title\">Clear conversation?</h3>" +
      "<p>This docked investigation's transcript is cleared; the investigation itself is not cancelled. " +
      "The dialog stacks above the dock rail (z 100 vs 60) and traps focus while open.</p>" +
      '<div class="dock-modal-actions"><button type="button" data-variant="cancel">Keep transcript</button>' +
      '<button type="button" data-variant="danger">Clear transcript</button></div></div>';
    modal.addEventListener("click", (event) => {
      if (event.target === modal || event.target.dataset.variant) {
        // The dialog PROMISES the transcript is cleared — make the danger
        // button actually clear it, via pane state (paneLog is re-rendered
        // from it). Cancel and backdrop clicks keep the transcript.
        if (event.target.dataset.variant === "danger" && activeId) {
          const pane = panes.get(activeId);
          pane.excerpt = "";
          // The cleared state is fresh-empty content, never "last observed"
          // — otherwise the D10 cached label would mark content that was
          // never observed (fresh-eyes review).
          pane.cached = false;
          render();
        }
        hideModal();
      }
    });
    modal.addEventListener("keydown", (event) => {
      // Stop the modal's Escape before it reaches the document handler that
      // closes the FAB composer — the modal owns this keypress (finding
      // from review 7793103962): focus restores to the invoker and the
      // composer stays open.
      if (event.key === "Escape") { event.stopPropagation(); hideModal(); return; }
      if (event.key !== "Tab") return;
      const focusables = Array.from(modal.querySelectorAll("button"));
      if (focusables.length === 0) return;
      const idx = focusables.indexOf(document.activeElement);
      event.preventDefault();
      const backwards = event.shiftKey;
      let next = backwards ? idx - 1 : idx + 1;
      if (idx === -1) next = backwards ? focusables.length - 1 : 0;
      if (next < 0) next = focusables.length - 1;
      if (next >= focusables.length) next = 0;
      focusables[next].focus();
    });
    document.body.appendChild(modal);
    modal.querySelector("button").focus();
  }

  window.InvestigationDockStudy = { panes, openPane, activate, closePane, setPaneWidth };
})();
