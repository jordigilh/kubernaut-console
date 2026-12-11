// Generated-client seam for the kubernaut AF Console REST API (console#313).
//
// DD-API-001 requires console reads to go through an OpenAPI-generated
// client: the request surface (paths, path parameters, query parameters and
// their types) is generated from the vendored, pinned spec
// (../../oas/apifrontend-v1.yaml, see oas/pin.json) via openapi-typescript +
// openapi-fetch. This module adapts the generated client to the console
// adapter seams without weakening a single fail-closed rule:
//
// - The injected FetchFn contract is preserved EXACTLY: the generated client
//   receives a custom Request stand-in so the adapter's fetchImpl is still
//   called as fetchImpl(url, init) with method/headers/signal/credentials/
//   cache passed through unmodified. No global Request/URL machinery touches
//   relative console paths (baseUrl "" stays relative, per the host proxy
//   seam).
// - Response bodies are NOT consumed by the client (parseAs: "stream"):
//   strict envelope validation, exact-identity binding and the body-parse
//   deadline race stay in the adapters, where tests pin them. For non-ok
//   responses the already-parsed body is surfaced as `error` (parsed JSON
//   when parseable, raw text otherwise) so error-state correlation fields
//   (AU-3 request_id) remain observable without re-reading a consumed body.
// - SI-10: query parameters are built by the generated, schema-typed params
//   surface. Adapters pass undefined for absent keys (never empty strings):
//   the ratified D2 contract makes a supplied-but-empty value a 400, so
//   "absent" must stay absent on the wire.

import createClient from "openapi-fetch";
import type { paths } from "./apifrontend-v1.gen";
import type { FetchFn } from "../../providers/config";

/** openapi-fetch's client type over the generated console contract. */
export type ConsoleApiClient = ReturnType<typeof createClient<paths>>;

/**
 * Request stand-in passed to the shimmed fetch. openapi-fetch always
 * constructs a Request before calling fetch; with Node/undici semantics a
 * relative URL would throw there. This class captures the constructed
 * request verbatim so the shim can hand the original (url, init) straight
 * to the adapter's FetchFn.
 */
/** Canonical HTTP display casing ("accept" -> "Accept", "content-type" -> "Content-Type"). */
function canonicalHeaderName(name: string): string {
  return name.split("-").map((segment) => (segment.length > 0 ? segment[0].toUpperCase() + segment.slice(1) : segment)).join("-");
}

class ConsoleApiRequest {
  readonly url: string;
  readonly method: string;
  /** The exact init object openapi-fetch built, with plain-object headers. */
  readonly init: RequestInit;
  constructor(url: string, init?: RequestInit) {
    this.url = url;
    // openapi-fetch merges headers into a Headers instance, which (per the
    // fetch spec) lowercases field names and hides them from object spread.
    // The console adapter seam (and its tests) treats init.headers as a
    // plain record with canonical casing: `...init.headers` spread must keep
    // every transport header (Accept, Authorization). Normalize here, once,
    // centrally — field names are case-insensitive per RFC 9110, and the
    // canonical form is what the adapters have always sent.
    const headers = init?.headers;
    if (headers instanceof Headers) {
      const plain: Record<string, string> = {};
      for (const [key, value] of headers.entries()) plain[canonicalHeaderName(key)] = value;
      this.init = { ...init, headers: plain };
    } else {
      this.init = init ?? {};
    }
    this.method = (init?.method as string) ?? "GET";
  }
}

/** Headers instance surfaced for Response-like test doubles without one. */
const EMPTY_HEADERS = typeof Headers !== "undefined" ? new Headers() : ({} as Headers);

/**
 * openapi-fetch reads response.headers unconditionally; the console FetchFn
 * seam has always accepted any Response-like (tests inject minimal doubles
 * with only status/json). This keeps that seam contract: a double without
 * headers sees an empty one instead of a client crash, and real Response
 * objects pass through untouched.
 */
function withGuaranteedHeaders(response: unknown): unknown {
  if (response !== null && typeof response === "object") {
    const headers = (response as { headers?: unknown }).headers;
    if (headers !== null && headers !== undefined) return response;
  }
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
   * paths stay relative behind the host proxy; tests may pin an origin.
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
    // NOTE: the client never consumes a body: every consoleApiGet request
    // passes parseAs "stream" so adapters own strict validation and the
    // deadline race (see module doc). Non-ok bodies arrive via `error`.
  });
}

/** Generated path literal helper: narrows to the console GET route keys. */
export type ConsoleGetPath = { [K in keyof paths]: paths[K] extends { get: unknown } ? K : never }[keyof paths];

/** Result of a console read through the generated client. */
export interface ConsoleApiResult {
  /** Original Response (body unread on ok; consumed on non-ok). */
  response: Response;
  /** Parsed non-ok body (JSON when parseable, raw text otherwise). */
  errorBody: unknown;
}

/**
 * Issue a GET through the generated client and normalize the result for the
 * adapters' fail-closed handling. Mirrors the previous transport honestly:
 * the deadline race stays with the caller — race the returned promise.
 */
export async function consoleApiGet(
  client: ConsoleApiClient,
  path: ConsoleGetPath,
  init: { params?: unknown; headers?: Record<string, string>; signal?: AbortSignal; credentials?: RequestCredentials; cache?: RequestCache } = {},
): Promise<ConsoleApiResult> {
  const result = await client.GET(path as never, {
    ...(init as object),
    parseAs: "stream",
  } as never);
  return { response: result.response, errorBody: (result as { error?: unknown }).error };
}
