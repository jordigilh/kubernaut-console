// Consumer-side strict type-check of the PUBLISHED declarations
// (console#318, follows the #315 review-repro): tsc runs over the built
// `dist` entry with `skipLibCheck: false` and `strict: true`, the way an
// external consumer with a clean toolchain does. The package's own build
// uses `skipLibCheck: true`, which cannot see these debts — this check
// makes silently-broken published declarations fail CI instead of
// shipping (SA-11 / ASVS V1.14.4 build-verification).
//
// It must run AFTER `pnpm --filter @kubernaut/ui-core run build`.
//
// Every import below is a real consumer use, not coverage theater:
// - ConsoleGetPath: the #315 repro line (the generated-declaration chain).
// - FixtureScopeProps / OverviewPageProps / InvestigationsReadService:
//   the two #318 declaration debts (fixture-scope's ScopeFixtureData and
//   overview-page's InvestigationsReadService reference) — forcing these
//   prop/service types to resolve makes their whole declaration chain
//   (index.d.ts → page .d.ts → read-module .d.ts) type-check strictly.

import type {
  ConsoleGetPath,
  FixtureScopeProps,
  InvestigationsReadService,
  OverviewPageProps,
} from "../dist/index.d.ts";

// The #315 repro line, verbatim: a typed path from the generated client
// chain must accept a documented console path.
export const consolePath: ConsoleGetPath = "/api/v1/console/clusters";

// Host-side aliases: a consumer composing the published screens must be
// able to name their prop types and the host-injected investigations
// service. Declaring the aliases forces tsc to resolve every type those
// declarations reference (ScopeFixtureData included).
export type FixtureScopeHostProps = FixtureScopeProps;
export type OverviewHostProps = OverviewPageProps;
export type InvestigationsHostService = InvestigationsReadService;

// A consumer wiring the host service seam: the published service type
// must be nameable in a strict signature.
export function wireInvestigations(
  service: InvestigationsReadService | undefined,
): InvestigationsReadService | undefined {
  return service;
}
