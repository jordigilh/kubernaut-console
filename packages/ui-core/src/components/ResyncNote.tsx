/** #402 (D7): one resync honest note — the shared surface for the
 * unavailable/failed, truncated, recorded AND the pre-#402
 * history-storage-degraded, draft-restored and peer-kept notices (gate
 * rounds: those hand-rolled the identical DOM and were folded in). The
 * .kn-chat .kn-restored-notice CSS rule is the chat surface's single
 * padding source; the read-only investigations pane carries its own scoped
 * copy of that rule (.kn-inv-terminal-history > .kn-restored-notice in
 * investigation-chat-surface.css, pinned to parity by contract test).
 * role=status, announced text per WCAG 1.3.1/4.1.2; the composer
 * stays usable in every state.
 * #510: a LEAF module (no presenter imports) so the console layer renders
 * the same note without importing ChatContainer — the presenter seam stays
 * intact (the host never imports the presenter). */
export function ResyncNote({ title, text }: { title: string; text: string }) {
  return (
    <div className="kn-restored-notice" role="status">
      <div className="kn-approval-denied-card">
        <strong>{title}</strong>
        <p>{text}</p>
      </div>
    </div>
  );
}

/** #510 (D7): the incomplete-history standing note — ONE component for
 * BOTH renderers (the chat owner's resync note stack and the read-only
 * investigations pane) so the markup and title cannot drift between the
 * surfaces; the body is VARIANT-scoped because the surfaces state
 * different facts: the chat surface re-walks recorded progress ("since
 * last viewed… content may repeat"), while the pane renders a static
 * transcript that simply omits the evicted content. Set by a save-time or
 * read-time keyed eviction, or a resync gap. AU-2/AU-3: a restored
 * transcript never renders evicted keyed content as complete history. */
export function HistoryIncompleteNote({ variant }: { variant: "chat" | "pane" }) {
  return (
    <ResyncNote
      title="Recorded progress incomplete"
      text={variant === "chat"
        ? "Some earlier progress since this conversation was last viewed is not shown. Content may repeat what is already shown."
        : "Some earlier progress in this conversation is not shown."}
    />
  );
}
