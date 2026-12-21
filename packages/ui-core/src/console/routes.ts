// Production console route model for kubernaut-console #169.
//
// The hash templates in docs/design/console/screen-inventory.json are offline
// design studies, not the production route contract. These paths implement the
// accepted navigation (docs/design/console/design-and-navigation.md): one
// canonical set of link identities and route destinations, normal browser
// Back/Forward/direct-link semantics, and exact-match resolution with no
// first-record or list fallback when a reference is absent or malformed.

import type { NavigationId, ScreenId } from "./registry";

// #358 (ADR-014): "chat" was removed from this union with the retired
// /chat destination — the dock is the chat surface on every screen.
export type ConsoleScreenId = ScreenId;

export interface ConsoleRoute {
  screenId: ConsoleScreenId;
  params: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string>>;
}

interface RoutePattern {
  screenId: ConsoleScreenId;
  /** Path segments; segments starting with ":" are parameters. */
  segments: readonly string[];
}

const P = (screenId: ConsoleScreenId, path: string): RoutePattern => ({
  screenId,
  segments: path.split("/").filter((segment) => segment !== ""),
});

// Order matters only for readability; matching below sorts by specificity
// (more segments first, then more literal segments first) so `/approvals`
// never shadows `/approvals/review/:requestId`.
// #358 (ADR-014): the /chat destination is RETIRED with the single-chat
// page — the investigation dock is the console's chat surface on every
// screen. Retired exactly the way #233 retired /policies/approval: no
// alias, no redirect — exact-match fail-closed routing hard-404s it so
// every path keeps one deterministic meaning (design-and-navigation.md:
// one canonical set of destinations).
const patterns: readonly RoutePattern[] = [
  P("overview", "/"),
  P("approvals.inbox", "/approvals"),
  P("approvals.review", "/approvals/review/:requestId"),
  P("investigations.list", "/investigations"),
  P("investigations.case", "/investigations/case/:caseId"),
  P("investigations.workspace", "/investigations/workspace/:rrId"),
  P("workflows.catalog", "/workflows"),
  P("workflows.detail", "/workflows/:workflowId"),
  P("workflows.executions", "/executions"),
  P("executions.detail", "/executions/:executionId"),
  // #381: the audit-reconstructed execution-history detail — a qualified
  // sibling of the live detail route, never merged with it (the same screen
  // family, distinct path and distinct evidence). The query keys carry the
  // row's qualified address (correlationId/clusterId/namespace) so the
  // bounded DS scan resolves exactly the listed row, never a cross-
  // namespace namesake.
  P("executions.history", "/executions/:executionId/history"),
  // #322: the verification surface is execution-keyed, mirroring the served
  // read (GET /api/v1/console/executions/{executionID}/verification — the
  // delivered kubernaut#2766 contract resolves the chain execution →
  // RemediationRequest → EffectivenessAssessment by recorded references
  // only, and neither the served record set nor the executions list exposes
  // an assessment-id key). The retired assessment-id path
  // (/verifications/:assessmentId) is gone exactly the way #233 retired
  // /policies/approval: no alias, no redirect — it hard-404s below.
  P("outcomes.verification", "/executions/:executionId/verification"),
  P("resources.list", "/resources"),
  P("resources.detail", "/resources/:resourceId"),
  P("clusters.list", "/clusters"),
  P("clusters.detail", "/clusters/:clusterId"),
  P("governance.policies", "/policies"),
  P("policies.context", "/policies/context"),
  P("policies.scope", "/policies/scope"),
  P("governance.audit", "/audit"),
  P("audit.event", "/audit/events/:eventId"),
  P("administration", "/administration"),
  P("settings.console", "/settings/console"),
  // settings.platform was retired by the #323 contract audit: the sanitized
  // effective-configuration read it awaited is CLOSED NOT_PLANNED upstream
  // (kubernaut#2767 — empty allow-list; retention already served by the
  // #2749 audit-lifecycle read). /settings/platform hard-404s below exactly
  // the way #233 retired /policies/approval and N05 retired the pre-N05
  // /overview path: no alias, no redirect.
  P("settings.access", "/settings/access"),
];

const byScreenId = new Map(patterns.map((pattern) => [pattern.screenId, pattern]));

function specificity(pattern: RoutePattern): number {
  const literals = pattern.segments.filter((segment) => !segment.startsWith(":")).length;
  return pattern.segments.length * 100 + literals;
}

const orderedPatterns = [...patterns].sort((a, b) => specificity(b) - specificity(a));

/** decodeURIComponent that fails closed (unknown route) on malformed input. */
function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseQuery(search: string): Record<string, string> {
  const query: Record<string, string> = {};
  if (!search) return query;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const [key, value] of params) query[key] = value;
  return query;
}

function splitPathname(pathname: string): string[] | null {
  let path = pathname;
  // Tolerate exactly one trailing slash; anything else with an internal empty
  // segment (e.g. `/approvals//review/x`) is not an exact match and must fail
  // closed rather than silently normalizing to a valid route.
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  if (path.includes("//")) return null;
  return path.split("/").filter((segment) => segment !== "");
}

/**
 * Resolve a pathname (and optional search string) to a console route.
 * Returns null for any unknown route; an absent or malformed reference never
 * falls back to another screen or record.
 */
export function parseConsoleRoute(pathname: string, search?: string): ConsoleRoute | null {
  const segments = splitPathname(pathname);
  if (segments === null) return null;
  for (const pattern of orderedPatterns) {
    if (pattern.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < segments.length; i++) {
      const expected = pattern.segments[i];
      if (expected.startsWith(":")) {
        const decoded = decode(segments[i]);
        if (decoded === null || decoded === "") {
          matched = false;
          break;
        }
        params[expected.slice(1)] = decoded;
      } else if (expected !== segments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { screenId: pattern.screenId, params, query: parseQuery(search ?? "") };
  }
  return null;
}

/**
 * Build the path for a screen. Throws when a required route parameter is
 * missing or empty — an absent reference must never silently format to a
 * broader screen (list fallback) the way prototype routes never resolved by
 * name/latest/first record.
 */
export function formatConsoleRoute(
  screenId: ConsoleScreenId,
  params: Readonly<Record<string, string>> = {},
  query: Readonly<Record<string, string>> = {},
): string {
  const pattern = byScreenId.get(screenId);
  if (!pattern) throw new Error(`No console route is defined for screen "${screenId}"`);
  let path = "";
  for (let i = 0; i < pattern.segments.length; i++) {
    const segment = pattern.segments[i];
    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      const value = params[name];
      if (value === undefined || value === "") {
        throw new Error(`Console route for "${screenId}" requires parameter "${name}"`);
      }
      // "." / ".." would be normalized away by the browser (or escape the
      // console path space), breaking format/parse symmetry; reject them.
      if (value === "." || value === "..") {
        throw new Error(`Console route parameter "${name}" must not be "." or ".."`);
      }
      path += `/${encodeURIComponent(value)}`;
    } else {
      path += `/${segment}`;
    }
  }
  if (path === "") path = "/";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") search.set(key, value);
  }
  const queryString = search.toString();
  return queryString ? `${path}?${queryString}` : path;
}

/**
 * True for a path-parameter value formatConsoleRoute can compose into an
 * addressable route segment: the throw set expressible for a string value —
 * empty and the "." / ".." dot segments the browser normalizes away
 * (#112/#331); the formatter's undefined arm is prevented by the
 * string-typed callers.
 *
 * The adapter row gates and screen link gates share this predicate so a
 * served or host-composed reference the formatter would throw on fails
 * closed before it can crash a render (the #334/#337 dot-segment family),
 * exactly the way validAuditEventReference does for audit event ids.
 * Exact-match on the raw value, mirroring the formatter: a padded value
 * like " .." encodes to one literal segment and round-trips honestly, so
 * it stays addressable.
 */
export function validRouteParameter(value: string): boolean {
  return value !== "" && value !== "." && value !== "..";
}

/** Section-level navigation destination for each sidebar entry. */
export const sectionScreens: Readonly<Record<NavigationId, ScreenId>> = {
  approvals: "approvals.inbox",
  investigations: "investigations.list",
  overview: "overview",
  workflows: "workflows.catalog",
  resources: "resources.list",
  clusters: "clusters.list",
  policies: "governance.policies",
  administration: "administration",
};

/** Navigation section a screen belongs to, for aria-current linkage. */
export function sectionForScreen(screenId: ConsoleScreenId): NavigationId | undefined {
  for (const [section, screen] of Object.entries(sectionScreens)) {
    if (screen === screenId) return section as NavigationId;
  }
  switch (screenId) {
    case "approvals.review":
      return "approvals";
    case "investigations.case":
    case "investigations.workspace":
      return "investigations";
    case "workflows.detail":
    case "workflows.executions":
    case "executions.detail":
    case "outcomes.verification":
    case "executions.history":
      return "workflows";
    case "resources.detail":
      return "resources";
    case "clusters.detail":
      return "clusters";
    case "policies.context":
    case "policies.scope":
    case "governance.audit":
    case "audit.event":
      return "policies";
    case "settings.console":
    case "settings.access":
      return "administration";
    default:
      return undefined;
  }
}
