import type { AuthContextValue } from "../providers/auth";

/**
 * #403: the banner chip renders only for a verified principal — the cells
 * that click its link mirror the production AuthContext. Shared so the
 * per-file copies cannot drift.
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
  isLoading: false,
  error: null,
};
