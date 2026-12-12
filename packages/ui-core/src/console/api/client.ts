// Generated-client seam for the kubernaut AF Console REST API (console#313).
//
// DD-API-001 requires console reads to go through an OpenAPI-generated
// client: the request surface (paths, path parameters, query parameters and
// their types) is generated from the vendored, pinned spec
// (../../oas/apifrontend-v1.yaml, see oas/pin.json) via openapi-typescript +
// openapi-fetch. This module adapts the generated client to the console
// adapter seams without weakening a single fail-closed rule:
//
// - Paths AND params are compile-time typed against the generated contract:
//   consoleApiGet is generic over the route literal, so a wrong query key,
//   wrong path parameter or wrong value type fails the build (never the
//   wire). No `as never`-style casts anywhere in the seam.
// - The injected FetchFn contract is preserved EXACTLY: the generated client
//   receives a custom Request stand-in so the adapter's fetchImpl is still
//   called as fetchImpl(url, init) with method/headers/credentials/cache/
//   signal passed through unmodified. No global Request/URL machinery touches
//   relative console paths (baseUrl "" stays relative, per the host proxy
//   seam); openapi-fetch's injected init extras (redirect, body) are dropped
//   so init stays byte-equivalent to the hand-rolled era.
// - Response bodies are NOT consumed by the client (parseAs: "stream"):
//   strict envelope validation, exact-identity binding and the body-parse
//   deadline race stay in the adapters, where tests pin them. For non-ok
//   responses the already-parsed body is surfaced as `error` (parsed JSON
//   when parseable, raw text otherwise) so error-state correlation fields
//   (AU-3 request_id) remain observable without re-reading a consumed body.
// - SI-10: query parameters are built by the generated, schema-typed params
//   surface. Adapters pass undefined for absent keys. A caller that
//   deliberately supplies an empty-string value owns that choice: it is
//   forwarded as a supplied-but-empty value and the server rejects it with
//   400 per the ratified D2 contract — the client never silently drops or
//   silently empties a supplied parameter.
// - Tokens: a Bearer token is added by the adapter as a request header and
//   only transits the generated client's in-memory header merge; the client
//   never places it in a URL. It is re-materialized as a plain header record
//   before the injected FetchFn runs.

import createClient from "openapi-fetch";
import type { paths } from "./apifrontend-v1.gen";
import type { FetchFn } from "../../providers/config";

/** openapi-fetch's client type over the generated console contract. */
export type ConsoleApiClient = ReturnType<typeof createClient<paths>>;

/** Generated GET route keys of the console contract. */
export type ConsoleGetPath = { [K in keyof paths]: paths[K] extends { get: unknown } ? K : never }[keyof paths];

/** Generated parameters type for one console GET route. */
export type ConsoleGetParams<P extends ConsoleGetPath> = paths[P]["get"] extends { parameters: infer T } ? T : never;

/** Generated query-parameter record for one console GET route. */
export type ConsoleGetQuery<P extends ConsoleGetPath> = ConsoleGetParams<P> extends { query?: infer Q } ? Q : never;

/**
 * Request stand-in passed to the shimmed fetch. openapi-fetch always
 * constructs a Request before calling fetch; with Node/undici semantics a
 * relative URL would throw there. This class captures the constructed
 * request verbatim so the shim can hand the original (url, init) straight
 * to the adapter's FetchFn.
 */
class ConsoleApiRequest {
  readonly url: string;
  readonly method: string;
  /** The exact init object openapi-fetch built, with plain-object headers. */
  readonly init: RequestInit;
  constructor(url: string, init?: RequestInit) {
    this.url = url;
    // openapi-fetch merges headers into a Headers instance, which (per the
    // fetch spec) lowercases field names and hides them from object spread,
    // and unconditionally adds `redirect: "follow"` and a `body` key to the
    // request init. The console adapter seam (and its tests) treats
    // init.headers as a plain record with canonical casing and init free of
    // injected extras: normalize here, once, centrally. Header field names
    // are case-insensitive per RFC 9110; the canonical form is what the
    // adapters have always sent, and the stripped extras equal the fetch
    // defaults anyway.
    const headers = init?.headers;
    const rest: Record<string, unknown> = { ...(init ?? {}) };
    delete rest.redirect;
    delete rest.body;
    if (headers instanceof Headers) {
      const plain: Record<string, string> = {};
      for (const [key, value] of headers.entries()) plain[canonicalHeaderName(key)] = value;
      rest.headers = plain;
    }
    this.init = rest as RequestInit;
    this.method = (init?.method as string) ?? "GET";
  }
}

/** Canonical HTTP display casing ("accept" -> "Accept", "content-type" -> "Content-Type"). */
function canonicalHeaderName(name: string): string {
  return name.split("-").map((segment) => (segment.length > 0 ? segment[0].toUpperCase() + segment.slice(1) : segment)).join("-");
}

/** Headers instance surfaced for Response-like test doubles without one. */
const EMPTY_HEADERS = typeof Headers !== "undefined" ? new Headers() : ({} as Headers);

/**
 * openapi-fetch reads response.headers unconditionally; the console FetchFn
 * seam has always accepted any Response-like (tests inject minimal doubles
 * with only status/json). This keeps that seam contract working: a double
 * with no headers — or inert headers that cannot answer get() — sees an
 * empty instance instead of a client crash, and real Response objects pass
 * through untouched.
 */
function withGuaranteedHeaders(response: unknown): unknown {
  // A real Response (any runtime: browser, jsdom, undici) has everything
  // openapi-fetch touches — headers.get, ok, text — so it passes through
  // untouched. Anything else is a test double of unknown completeness and
  // gets the synthesizing proxy, so the FetchFn seam keeps accepting minimal
  // { status, json }-style doubles exactly as the hand-rolled era did.
  if (typeof Response !== "undefined" && response instanceof Response) return response;
  return new Proxy(response as object, {
    get(target, property) {
      if (property === "headers") return EMPTY_HEADERS;
      if (property === "ok" && !("ok" in (target as object))) {
        const status = (target as { status?: unknown }).status;
        return typeof status === "number" && status >= 200 && status < 300;
      }
      if (property === "text" && !("text" in (target as object))) {
        // json-only error doubles keep their parsed body observable; an
        // unparseable error body is non-fatal (the adapters' honest
        // fallback message owns that case), matching the previous seam
        // where a throwing json() read resolved the error body as
        // undefined.
        return async () => {
          try {
            const parsed = await (target as { json?: () => Promise<unknown> }).json?.();
            return typeof parsed === "string" ? parsed : JSON.stringify(parsed) ?? "";
          } catch {
            return "";
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export interface ConsoleApiClientOptions {
  /** Host transport seam (tests inject mocks here); defaults to global fetch. */
  fetchImpl?: FetchFn;
  /**
   * Origin prefix for every generated path. Adapters keep the "" default so
   * paths stay relative behind the host proxy; tests may pin an origin. A
   * trailing slash is normalized away (openapi-fetch behavior).
   */
  baseUrl?: string;
}

/**
 * Create the generated console client over the pinned AF OpenAPI contract.
 * The returned client's GET/POST methods take generated path literals and
 * schema-typed params; transport goes through options.fetchImpl unchanged.
 */
export function createConsoleApiClient({ fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "" }: ConsoleApiClientOptions = {}): ConsoleApiClient {
  return createClient<paths>({
    baseUrl,
    fetch: (input: unknown) =>
      Promise.resolve(fetchImpl((input as ConsoleApiRequest).url, (input as ConsoleApiRequest).init)).then(
        (response) => withGuaranteedHeaders(response) as Response,
      ),
    Request: ConsoleApiRequest as unknown as typeof Request,
  });
}

/** Result of a console read through the generated client. */
export interface ConsoleApiResult {
  /** Original Response (body unread for ok; consumed for non-ok). */
  response: Response;
  /** Parsed non-ok body (JSON when parseable, raw text otherwise). */
  errorBody: unknown;
}

/** Transport options for one console GET, all optional and seam-faithful. */
export type ConsoleApiGetInit<P extends ConsoleGetPath> = {
  /** Generated, schema-typed parameters for the route (query and/or path). */
  params?: ConsoleGetParams<P>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  cache?: RequestCache;
};

/**
 * Issue a GET through the generated client and normalize the result for the
 * adapters' fail-closed handling. The route literal and its parameters are
 * compile-time checked against the generated contract. Mirrors the previous
 * transport honestly: the deadline race stays with the caller — race the
 * returned promise.
 */
export async function consoleApiGet<P extends ConsoleGetPath>(
  client: ConsoleApiClient,
  path: P,
  init: ConsoleApiGetInit<P> = {},
): Promise<ConsoleApiResult> {
  // The public surface is fully typed against the generated contract (wrong
  // path literal, query key or value type fails the build at every call
  // site). TypeScript cannot prove assignability of a *generic* init to
  // openapi-fetch's conditional MaybeOptionalInit<paths[P], "get"> for an
  // unresolved P (concrete routes check fine — that is a checker limitation,
  // not a typing hole), so the internal call re-declares the same generic
  // signature rather than erasing it with `as never`.
  const get = client.GET as <P2 extends ConsoleGetPath>(
    path: P2,
    init: ConsoleApiGetInit<P2> & { [key: string]: unknown },
  ) => Promise<{ response: Response; data?: unknown; error?: unknown }>;
  const result = await get(path, {
    ...init,
    // Never let the generated client consume an ok body: adapters own
    // strict validation and the deadline race. Non-ok bodies arrive
    // pre-parsed via `error`.
    parseAs: "stream",
  });
  return { response: result.response, errorBody: result.error };
}
