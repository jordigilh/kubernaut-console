import type { KubernautAuthProvider, KubernautUser } from "@kubernaut/ui-core";
import { AuthenticationRequiredError, AuthenticationSupersededError, AuthenticationUnavailableError } from "@kubernaut/ui-core";

const USE_MOCK = import.meta.env.VITE_MOCK_A2A === "true";

/**
 * Bound on the userinfo verification so a stalled proxy response (headers
 * or body) cannot hang the shared single-flight promise forever — a hang
 * would leave every later getUser() joined to the dead request with no
 * retry path (availability: the access screen and approvals verification
 * both stay fail-closed-and-retryable instead of a perpetual Loading).
 */
const DEFAULT_USERINFO_TIMEOUT_MS = 10_000;

export interface ProxyAuthProviderOptions {
  /** Test seam for the userinfo deadline; production uses the 10s default. */
  userinfoTimeoutMs?: number;
}

/**
 * Auth provider for oauth2-proxy mode. Token acquisition is a no-op since
 * the reverse proxy injects auth headers. User info is fetched from the
 * proxy's userinfo endpoint.
 */
export class ProxyAuthProvider implements KubernautAuthProvider {
  private principal: { iss: string; sub: string; sid: string } | undefined;
  private revision = 0;
  private readonly userinfoTimeoutMs: number;

  constructor(options: ProxyAuthProviderOptions = {}) {
    this.userinfoTimeoutMs = Math.max(1, options.userinfoTimeoutMs ?? DEFAULT_USERINFO_TIMEOUT_MS);
  }

  async getToken(): Promise<string> {
    return "";
  }

  async getUser(): Promise<KubernautUser> {
    if (USE_MOCK) {
      return { name: "Dev User", email: "dev@localhost", initials: "DU", principalKey: "mock:dev-user" };
    }

    const revision = ++this.revision;
    // One deadline covering both the response headers and the res.json()
    // body read. The abort signal is handed to fetch (aborting also
    // interrupts a stalled body read in the browser), and each awaited
    // step is raced against the abort so a consumer that ignores the
    // signal still fails at the deadline.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.userinfoTimeoutMs);
    const raced = <T>(step: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error("userinfo verification timed out"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      step.then((value) => { controller.signal.removeEventListener("abort", onAbort); resolve(value); },
        (reason) => { controller.signal.removeEventListener("abort", onAbort); reject(reason); });
    });
    try {
      let res: Response;
      try { res = await raced(fetch("/oauth2/userinfo", { signal: controller.signal })); }
      catch {
        if (revision !== this.revision) throw new AuthenticationSupersededError();
        if (controller.signal.aborted) throw new AuthenticationUnavailableError("Timed out verifying authentication");
        throw new AuthenticationUnavailableError("Unable to verify authentication");
      }
      if (revision !== this.revision) throw new AuthenticationSupersededError();
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new AuthenticationRequiredError();
        }
        throw new AuthenticationUnavailableError(`HTTP ${res.status}`);
      }
      let data: unknown;
      try {
        data = await raced(res.json());
      } catch {
        if (revision !== this.revision) throw new AuthenticationSupersededError();
        if (controller.signal.aborted) throw new AuthenticationUnavailableError("Timed out verifying authentication");
        throw new AuthenticationRequiredError();
      }
      return this.parseUserinfo(data, revision);
    } finally {
      clearTimeout(timer);
    }
  }

  private parseUserinfo(data: unknown, revision: number): KubernautUser {
    if (revision !== this.revision) throw new AuthenticationSupersededError();
    const record = data && typeof data === "object" ? data as Record<string, unknown> : undefined;
    const claims = record?.additionalClaims && typeof record.additionalClaims === "object"
      ? record.additionalClaims as Record<string, unknown>
      : undefined;
    const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 2048 && value.trim() === value && !value.includes("\0");
    if (!claims || !valid(claims.iss) || !valid(claims.sub) || !valid(claims.sid) ||
        (this.principal && (claims.iss !== this.principal.iss || claims.sub !== this.principal.sub))) {
      throw new AuthenticationRequiredError();
    }
    // #167 (D11): a same-principal `sid` rotation is a session replacement,
    // not an authentication failure — the console fences the old owner and
    // activates a successor scoped to the new session generation. Changed
    // iss/sub remains an authentication-required transition.
    this.principal = { iss: claims.iss, sub: claims.sub, sid: claims.sid };
    const name = typeof record?.preferredUsername === "string" ? record.preferredUsername
      : typeof record?.user === "string" ? record.user
        : typeof record?.name === "string" ? record.name : "";
    const email = typeof record?.email === "string" ? record.email : "";
    return { name, email, initials: getInitials(name, email), principalKey: `${claims.iss}\u0000${claims.sub}`, authSession: claims.sid };
  }
}

function getInitials(name: string, email: string): string {
  if (name && name !== email) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  }
  if (email) {
    const local = email.split("@")[0];
    return local.slice(0, 2).toUpperCase();
  }
  return "??";
}
