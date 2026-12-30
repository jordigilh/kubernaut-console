import type { AuthContextValue } from "../providers/auth";
import { vi } from "vitest";

/**
 * fresh AuthContext fixture per calling cell — the banner chip renders
 * only for a verified principal, and the cells that click its link mirror
 * the production context. A FACTORY (never a module-level singleton): the
 * lifecycle's vi.fn seams would otherwise accumulate calls across cells and
 * make count-based assertions order-dependent. The lifecycle models
 * production semantics: invalidate() fences this tab (isCurrent flips to
 * false), mirroring IT-CONSOLE-340-017's local-lifecycle pattern — sign-out
 * cells can therefore exercise, not just state, the fence claim.
 */
export function makeChipAuth(): AuthContextValue {
  let current = true;
  return {
    provider: {
      getToken: async () => "",
      getUser: async () => ({
        name: "sre-user",
        email: "sre-user@kubernaut.ai",
        initials: "SR",
        principalKey: "test:sre-user",
      }),
    },
    user: {
      name: "sre-user",
      email: "sre-user@kubernaut.ai",
      initials: "SR",
      principalKey: "test:sre-user",
    },
    lifecycle: {
      generation: 1,
      isCurrent: () => current,
      // A vi.fn seam (arg-assertable) that MODELS production: invalidating
      // fences this tab (isCurrent flips to false). The boolean models the
      // cleanup outcome: TRUE is the shared fixture's outcome (its cleanup
      // cannot fail); cells probing the failure arm override the lifecycle
      // inline with a false-returning double.
      invalidate: vi.fn(() => { current = false; return true; }),
      observeBackendIncarnation: vi.fn(),
    },
    isLoading: false,
    error: null,
  };
}
