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

/** Required (non-optional) keys of an object type. */
type RequiredKeysOf<T> = ({ [K in keyof T]-?: undefined extends T[K] ? never : K })[keyof T];

/** True when the route's generated parameters carry at least one required key. */
export type ConsoleApiParamsRequired<P extends ConsoleGetPath> = RequiredKeysOf<ConsoleGetParams<P>> extends never ? false : true;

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
    // adapters have always sent. An EXPLICIT caller redirect policy
    // ("error"/"manual") is preserved — only the injected "follow" default
    // (which equals the fetch default anyway) is stripped.
    const headers = init?.headers;
    const rest: Record<string, unknown> = { ...(init ?? {}) };
    if (rest.redirect === "follow") delete rest.redirect;
    const method = (init?.method as string) ?? "GET";
    if (method === "GET") delete rest.body;
    let plainHeaders: Record<string, string> | undefined;
    if (headers instanceof Headers) {
      plainHeaders = {};
      for (const [key, value] of headers.entries()) plainHeaders[canonicalHeaderName(key)] = value;
      rest.headers = plainHeaders;
    }
    this.init = rest as RequestInit;
    this.method = method;
    this.#headers = plainHeaders ?? ((headers as Record<string, string>) ?? {});
  }
  // openapi-fetch hands this stand-in to onRequest middlewares as the
  // "request"; a middleware reading request.headers must not crash. Expose
  // a Headers VIEW over the canonical record (built once, cached): .get()
  // and .entries() work for readers, and the underlying record handed to
  // the injected FetchFn stays plain.
  #headers: Record<string, string>;
  #headersView: Headers | undefined;
  get headers(): Headers {
    if (this.#headersView === undefined) {
      this.#headersView = typeof Headers !== "undefined" ? new Headers(this.#headers) : (this.#headers as unknown as Headers);
    }
    return this.#headersView;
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
/**
 * openapi-fetch reads response.headers unconditionally and consumes the
 * error-body of every non-ok response. The console FetchFn seam has always
 * accepted any Response-like (tests inject minimal doubles with only
 * status/json), and the adapters have always mapped by STATUS when a body
 * could not be read. This wrapper keeps both contracts working:
 * - doubles missing headers/ok/text get synthesized members;
 * - a real Response whose error-body read fails (or a double's json-only
 *   body that throws) resolves text() as "" instead of letting the failure
 *   escape the client call — the status stays mappable, exactly as in the
 *   hand-rolled era. Everything else passes through by Reflect.
 */
function withGuaranteedHeaders(response: unknown): unknown {
  const isRealResponse = typeof Response !== "undefined" && response instanceof Response;
  return new Proxy(response as object, {
    get(target, property) {
      if (property === "headers" && !isRealResponse) return EMPTY_HEADERS;
      if (property === "ok" && !("ok" in (target as object))) {
        const status = (target as { status?: unknown }).status;
        return typeof status === "number" && status >= 200 && status < 300;
      }
      if (property === "text") {
        if ("text" in (target as object)) {
          // Guard the native read ONLY for error responses: a mid-body
          // transport failure on a NON-OK response must not reject the
          // whole client call — the adapters' status-based fallback
          // messages own that case, as they always have. An OK response
          // keeps the native semantics (a failed success-body read
          // rejects; callers consuming it must see the failure, never a
          // bogus empty string as success data).
          const native = (Reflect.get(target, "text", target) as () => Promise<string>).bind(target);
          const isOk = Boolean(Reflect.get(target, "ok", target));
          if (isOk) return native;
          return async () => {
            try {
              return await native();
            } catch {
              return "";
            }
          };
        }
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
 * Argument tuple for consoleApiGet: init is REQUIRED (with params) for
 * routes whose generated parameters have required keys — e.g. the {clusterID}
 * path parameter on detail routes or the correlation_id query parameter on
 * the audit route — and optional (params omittable) for the parameterless or
 * all-optional routes. A call that forgets a required parameter fails the
 * build, never the wire.
 */
export type ConsoleApiGetArgs<P extends ConsoleGetPath> = ConsoleApiParamsRequired<P> extends true
  ? [init: RequiredParamsInit<P>]
  : [init?: ConsoleApiGetInit<P>];

/** init shape when the route has required parameters: params must be present. */
export interface RequiredParamsInit<P extends ConsoleGetPath> extends ConsoleApiGetInit<P> {
  params: ConsoleGetParams<P>;
}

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
  ...args: ConsoleApiGetArgs<P>
): Promise<ConsoleApiResult> {
  const init = (args[0] ?? {}) as ConsoleApiGetInit<P>;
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
