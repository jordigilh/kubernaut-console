import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        // Storybook designer demos — validated by the visual-regression lane,
        // not unit tests (itemized in the 2026-11-27 production-readiness
        // audit's exclusion list). NOTE: must be a plain glob; the previous
        // "src/**/*.stories.{tsx}" single-element brace group is treated
        // literally by picomatch and silently matched nothing.
        "src/**/*.stories.tsx",
        "src/test/**",
        "src/spikes/**",
      ],
      thresholds: {
        // Documented business-logic coverage floors (production-readiness
        // audit rounds 1-2, 2026-11-27): statements/lines/functions >= 90.
        // Branches were raised from the adjudicated 88% floor to 90 by
        // issue #199: the named logic-tier arms (useChat stream/status
        // permutations, the approval fixture adapter's fail-closed arms,
        // the console read adapters' validation/prose arms, the wire
        // clients' session-fence and backend-incarnation arms) now carry
        // tests; the remaining presentation-tier render permutations
        // (ChatContainer, ApprovalReviewPage, KubernautChat) stay
        // advisory per audit round 2. NOTE: 90.74% measured at #199 leaves
        // a ~59-branch cushion over this floor; the floor is a ratchet —
        // any new/rewritten module below the package average spends from
        // that same cushion, so budget branch tests for new business
        // logic accordingly.
        statements: 90,
        lines: 90,
        functions: 90,
        branches: 90,
        // #167: new/rewritten modules carry the scoped-history business
        // logic and are held to the issue's ≥90% bar (glob-keyed object
        // form; the array form is silently ignored on vitest 5.1.0).
        "src/lib/chat-history-store.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
        "src/lib/page-chat-session.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
      },
    },
    server: {
      deps: {
        inline: ["@testing-library/jest-dom"],
      },
    },
  },
});
