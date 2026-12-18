# Operational console mockups

These are static design studies, **not production application code, live API contracts or an authentication system**. The authoritative DD/specification is [docs/design/console](../../docs/design/console/README.md).

Open locally:

- [Menu/approval study](navigation-demo.html): all menu areas and synthetic approval/workflow journeys; recorded golden excerpts remain separately selected and labelled.
- [Investigation layout study](navigation-investigation.html): current summary/conversation/activity layout with the accepted navigation.
- [Visual gallery](gallery.html):147 indexed captures; six current navigation/layout views followed by historical state references.
- [Status key](status-key.html): semantic color/shape/text reference.
- [Investigation dock study](investigation-dock.html): #358 multi-pane design study, Gmail-style — one active chat panel docked to the right edge of any console screen (narrow resizable rail, width-capped, the page never reflows or splits), minimized investigations stacked as dock bubbles under the active pane (phase pill, RR id, last-observed snippet, streaming indicator), the new-investigation FAB with its popover composer and cap-blocked refusal state below the stack, in-pane modal stacking, roving-tabindex keyboard navigation and D10 snippet honesty. No second live conversation, no live stream, no backend; operational actions stay inert. Superseded by the Rev 1 panel + popover direction below; kept as the archived design record.
- [Investigation panel + popover study](investigation-panel-popover-rev1.html): #358 Rev 1, rev 2 (Gmail direction) — attached mode restores the navigation-investigation composition (nav left, chat framed center, resizable case-summary rail right); detached mode is a single floating, draggable, keyboard-operable chat popover (role=dialog window, role=log aria-live body), designed to persist over any console screen — cross-screen persistence is an annotated runtime requirement of the real implementation; the study itself is single-screen. Decisions never render in the window (Needs decision banner with an Open panel CTA); 'Return to case' word-labelled close with sticky-dismissal semantics; Escape closes with focus restored to the panel composer; collapse-to-titlebar; mobile renders a bottom sheet (desktop-only drag); live-count sims (nav 'Investigations · 2 live' + titlebar '1 more live'); viewport-resize re-clamp; draft continuity via the textarea composer; scroll-to-bottom on re-attach; a role=status placeholder with an 'N new since detach' counter. The Rev 1 contract annotations panel in the prototype controls lists the binding runtime requirements (auto-pop-out on navigate-away for live/pending-decision sessions, single-popover contention rule, titlebar liveness + D10 labels with RR-id-first ordering, draft/focus continuity, mobile bottom sheet, single-presenter preservation).

No backend, installation or preview server is needed to open these files. Operational buttons remain inert where the study says so. External preview controls select synthetic examples, not real roles/topology/settings. Optional external video/provenance links are not runtime dependencies.

The GitOps layout document is separate from the inherited `rr-demo-02` relationship fixture and recorded golden cases. Its review link is not a production case/workspace mapping, cross-document draft persistence, live stream or recovered driver. Do not add replay/storage to make that boundary look implemented.

Current source assets, exact logo and paired colors are retained from the accepted study; `tokens.json` changes only portable provenance/authority metadata and the status guide returns to the current menu entry. Historical screenshots may show superseded chrome: follow the current written navigation/layout/decision contracts. The fixture projections are allowlisted synthetic/historical facts, not raw reasoning, tool payloads, secrets, private reports or current operational reads.

PR review corrections keep disclosure state on navigation buttons (with a data-only sidebar styling hook), refresh newly introduced notification-fixture deadlines on the same demo clock, and include capture state in gallery search. These are offline-study repairs, not new permissions, a live notification source or changes to the accepted navigation/layout. The notification store still deduplicates both sources and refuses to reopen terminal records; changing scope establishes a quiet baseline.

Within a scope, a fixture receives its deadline only on first introduction; repeated investigation or queue detections reuse it rather than extending expiry. That same record projects the displayed inbox/review deadline and immutable confirmation source. A newly projected deadline invalidates any open confirmation for that request without clearing the reason draft. This remains synthetic presentation, not an authoritative live decision/expiry implementation.

## Checks

From repository root:

```sh
python3 scripts/check-console-design.py
node scripts/check-console-design.mjs
```

The Python check is standard-library-only and read-only. The optional browser check requires the repository's existing Playwright and a preinstalled Chromium; it does not install anything, start a server or contact a backend. For an isolated worktree without dependencies, `DESIGN_TOOLING_PACKAGE_JSON` may point to another installed checkout's package.json. `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` may name an existing browser. Browser profiles and evidence use a fresh owned temporary directory; the result reports its scope and cleanup, not independent/full UX/runtime acceptance.

CI runs the Python verifier in build-and-test and the browser regressions in the E2E job after its existing Playwright installation. Notification regressions advance a controlled browser clock rather than waiting nineteen real minutes; they also check source deduplication, terminal-record guards and a quiet scope baseline. Failure evidence is uploaded separately from application E2E results.

Do not run old private exporters or copy their machine-dependent tests into this reference set. Changes should update the DDs, visual/source metadata and manifest together, retain honest fixture boundaries, and be verified against the actual changed bytes.
