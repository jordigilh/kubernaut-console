import type { AuthContextValue } from "../providers/auth";
import { vi } from "vitest";

/**
 * #403: the banner chip renders only for a verified principal — the cells
 * that click its link mirror the production AuthContext. Shared so the
 * per-file copies cannot drift. The lifecycle is a real object (vi.fn
 * seams) so sign-out cells can assert the fence invalidation actually
 * fires — a lifecycle-less fixture would silently no-op it.
 */
export const CHIP_AUTH: AuthContextValue = {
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
    isCurrent: () => true,
    invalidate: vi.fn(),
    observeBackendIncarnation: vi.fn(),
  },
  isLoading: false,
  error: null,
};
