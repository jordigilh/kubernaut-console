// Shared plain-click predicate for host SPA navigation links: an ordinary
// unmodified left click navigates in-app; modified clicks (new tab/window,
// shift, alt) keep native anchor behavior. One copy for every console screen
// (settings, overview).

export function plainClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}
