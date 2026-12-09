// Shared plain-click predicate for host SPA navigation links: an ordinary
// unmodified left click navigates in-app; modified clicks (new tab/window,
// shift, alt) keep native anchor behavior. Shared by the settings and
// overview screens (the shell header's inline copy predates this module).

export function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}
